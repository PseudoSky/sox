# Publishing Playbook

How to version, build, and publish the `@adhd/sox-*` packages in this monorepo to npm.

> sox-ecosystem publishes via **Changesets** (`.changeset/` + `@changesets/action` in
> `.github/workflows/release.yml`). The full design is `docs/plan/publishing/SCOPE.md` +
> `DECISIONS.md`; the coexistence with content-addressed identity is **ADR-0005**.

---

## Identity vs. release version (read this first)

Per **ADR-0003 / ADR-0005** there are **two axes that never read each other**:

- **npm semver** resolves the *package graph* (`npm i @adhd/sox-install-engine@^0.2`). Changesets
  drives the version + changelog and rewrites `workspace:*` → a real range at publish.
- **content checksum** (`sha256` of the built entrypoint) is the *sole* extension identity +
  integrity authority. The registry `source` may carry a version in its locator
  (`npm-package:@adhd/sox-extension-memory-server@1.1.0`) but that only **selects which bytes to
  fetch**; the fetcher recomputes the checksum and gates on it.

Extensions ship as **self-contained esbuild bundles** (Model A): zero `@adhd/sox-*` runtime deps
(those are devDependencies, inlined by the bundler); native addons (`better-sqlite3`, `sqlite-vec`)
stay external and are declared as real `dependencies`, installed via the `npm-package:` install mode.

### Patch-for-additive-API exception (owner-accepted)

A **purely additive** public-API change may ship as a **patch** even though strict semver would call
it a minor. Rationale: a minor bump on a `workspace:^`-depended package cascades a republish of
every dependent package (the `cascade-plan` gate flags exactly this), for a change no consumer must
act on. Shipping it as a patch keeps every dependent range valid and the cascade empty.

"Purely additive" means: no existing call site changes, no existing exported type narrows, and every
dependent's declared range still resolves. New optional config fields, new optional interface
members, and new exports qualify. A breaking or behavior-changing change does **not** — that is a
minor/major as usual. Precedent: the embedding funnel (`ServeBackendOptions.onClientCountChange`,
`EmbeddingProviderConfig.host`/`idleGraceMs`, `resetSharedFastembedHost`) shipped as
`@adhd/sox-service-proxy` 0.4.x / `@adhd/sox-embedding-provider` 0.5.x patches (owner accepted
2026-09-22).

---

## Prerequisites

- `npm login` — confirm `npm whoami` is a member of the `@adhd` scope.
- Publishing is protected by the account's security key. Locally the release approves each publish itself
  ([Passkey approval](#passkey-approval-local-publishes)); CI uses an npm **automation token**.
- `pnpm install` (pnpm workspace, `pnpm@10.11.1`). **Run `pnpm install` after any package.json dep
  change** or `pnpm publish` will fail to resolve the `workspace:` protocol.

---

## Passkey approval (local publishes)

npm asks for each publish to be approved on the web. Locally, the publish step of `pnpm release:prepared`
(`tools/release-publish.mjs`) answers that link with a stored passkey through the published
`@adhd/stealth-search` CLI (`stealth-search auth <link> --click <selector> --check <selector>`), which also ticks npm's "do not challenge
again" box. Nothing is typed or clicked by hand. The run ends with `release: publishes approved by passkey: <n>` and what
happened to the box; `0` means npm asked for no approval.

**How it works**

1. `node tools/release-publish.mjs --check` runs before anything is built. It requires the passkey store, an npm
   session (`npm whoami`) and the locked CLI, whose `auth` has the flags the release uses.
2. The CLI is installed from the npm registry into `${XDG_CACHE_HOME:-~/.cache}/sox-release/stealth-search`. It is
   not a workspace dependency, and no local checkout is used. It signs with your passkey, so
   `tools/npm-approval/cli-lock/` pins it and every dependency under it, with integrity hashes, and the install is
   frozen. To move to another version, set it exactly in `cli-lock/package.json`, run
   `pnpm install --lockfile-only --ignore-workspace` in that directory, review the lockfile diff and commit both.
3. `changeset publish` runs with no terminal on stdin, so it keeps publishing in parallel. Inside each
   `npm publish`, `tools/npm-approval/preload.cjs` receives npm's approval link and runs `auth`. The CLI answers one
   approval at a time, so approvals queue while uploads run side by side.
4. The CLI uses its default passkey store (`~/.adhd/stealth-browser/webauthn`), Chrome profile and CDP port. The
   release registers nothing, never opens the store and never prints the approval link.

With `CI` set all of this is off: the step is plain `changeset publish`, and npm uses its token.

**One-time prerequisite: the captured passkey**

The release reuses the npm passkey captured for the adhd repo's releases (adhd `PUBLISHING.md`, "Passkey approval").
A machine that already publishes adhd has nothing to do. On a new machine, capture it once:

```bash
pnpm dlx @adhd/stealth-search auth https://www.npmjs.com/login --visibility foreground --timeout-ms 900000
```

In the window, sign in to npm, add a **security key** in the account's two-factor settings, finish every step, then
close the window. The command reports `registered`. The browser profile must stay signed in to npm.

**Commands**

```bash
node tools/release-publish.mjs --check     # can this machine approve a publish?
node tools/release-publish.mjs --dry-run   # the same, then list what would publish; publishes nothing
node tools/release-publish.mjs             # publish what is unpublished (the last step of release:prepared)
```

**Troubleshooting**

A failed approval ends that publish with the reason and a next step, and stops the publishes still waiting for
approval. Packages already published stay published. `release:prepared` has by then rewritten `registry/index.json`,
so its clean-tree gate refuses a rerun: publish the rest with `node tools/release-publish.mjs`.

| The release says | Do this |
|---|---|
| `Could not install the locked @adhd/stealth-search@…` | The registry is unreachable, or what it serves does not match the lock. |
| `has no usable auth command` | Publish a CLI release that has `auth`, delete the cache directory above, rerun. |
| `No captured passkey` | Do the one-time capture above. |
| `npm has no session` | `npm login`. |
| `needs_action: the page needs a person` | Read the printed page title, hint and buttons. A password field means the profile is signed out: rerun the capture command and sign in. A renamed button: set `SOX_NPM_APPROVE_CLICK` to its selector. |
| `the approval did not finish in time` | Look at the release's Chrome window; another program may be holding it. |
| `signed, but npm did not accept the approval` | Check that npm still lists the security key. |
| `no approval link` | `npm login`, and check the account approves publishing with a security key. |
| `publish deadline` | Check the network and npm's status page. |

| Variable | Default | Use |
|---|---|---|
| `SOX_NPM_APPROVE_CLICK` | npm's security-key button | CSS selector, if npm redesigns the page |
| `SOX_NPM_APPROVE_CHECK` | npm's cooldown checkbox | CSS selector of the box ticked before the key answers |
| `SOX_NPM_APPROVE_CHECK_LABEL` | `Do not challenge` | label text the CLI uses to find the box |
| `SOX_NPM_APPROVE_TIMEOUT_MS` | 120000 | how long `auth` waits for the page to ask for the key |
| `SOX_NPM_APPROVE_GRACE_MS` | 60000 | extra time before a stuck `auth` is killed (limit: twice the timeout plus this) |
| `SOX_NPM_APPROVE_SETTLE_MS` | 180000 | how long npm has to accept a signed approval |
| `SOX_NPM_PUBLISH_DEADLINE_MS` | 900000 | hard limit on one `npm publish` |

---

## ⚠️ Gate ordering: every gate below runs BEFORE `changeset version`

`changeset status` and `cascade-plan` read the **pending** `.changeset/*.md` files, and
`changeset version` **consumes** those files. So once you have run `version`, both go red and stay
red — not because anything is wrong, but because the evidence they read no longer exists.
`check-changeset-surface` stays valid: it reads the CHANGELOG entry `version` wrote.

| Gate | Behaviour AFTER `changeset version` |
|---|---|
| `changeset status` | exits **1** — "packages have been changed but no changesets were found" |
| `cascade-plan` | **FAIL** — "could not cross-check against changeset status" / "static-graph closure and changesets-computed closure disagree" |
| `check-changeset-surface` | passes a changed surface only when the local version is not on npm, `CHANGELOG.md` has its `## <version>` entry, **and** no shipped code changed since that entry was committed (for a bundle, its workspace dependencies too) |

**Never run `changeset version` EARLY** — before every gate above has passed. It is the ordering
that matters, not the invocation: `version` consumes the evidence the gates read, so running it
first makes a correct release look catastrophic.

`release:prepared` is the **publish half only** — it does **not** version. Its steps, in the order
that matters:

1. `assert-release-tree-clean` — refuses outright if the working tree has any tracked change.
2. `release-publish --check` — local only: proves publishes can be approved
   ([Passkey approval](#passkey-approval-local-publishes)).
3. `check-publishable` — refuses a manifest that would 404 on install or ships a machine-local path.
4. `release-consumers` — who breaks downstream (read-only).
5. `build-index:publish` — portable `npm-package:` registry, for the CLI's embedded copy.
6. `SOX_REGISTRY_PUBLISH=npm nx build sox` — rebuilds the CLI **and its `dist/index.js`**.
7. `build-index:publish` **again** — re-hashes the CLI artifact step 6 just produced.
8. `embed-registry` — re-embeds the final index into the CLI's sidecar (checksum-neutral).
9. `release-publish` — `changeset publish`, approved by passkey locally.

Steps 5–7 are not redundant. The CLI ships a bundled copy of the registry, so the index must exist
*before* the CLI is built (step 5; skipping it is how `@adhd/sox-cli@1.2.1` shipped 31 `file://`
sources — PROD-BREAK-SOXCLI-121). But the `sox` row's own checksum covers the artifact that build
then produces, so a single pre-build generation mints it from the **pre-rebuild** binary — stale
against the very bytes being published, structurally, every release. Step 7 closes that.

**`pnpm release` no longer exists as a publish path.** It ran `changeset publish` with no rebuild
and no index regeneration, so it published whatever stale `dist/` happened to be on disk. It now
prints that explanation and exits 1.

### Checksums follow the locator, not your disk

A registry row whose `source` is `npm-package:<name>@<version>` is gated at install time against the
entrypoint **inside the published tarball** for that exact version — not against your `dist/`. So
`build-index` now **preserves** a committed checksum whenever the locator it regenerates is
unchanged, and re-derives from disk only when the version moved (i.e. this release is publishing
those bytes). Consequences:

- A local rebuild without a version bump can no longer silently re-pin a published row. That is the
  defect that took every fresh install down with `CHECKSUM MISMATCH` and needed `b5a90314` to repair
  by hand.
- To change a published row's checksum **without** a version bump — only ever to correct a pin
  against what npm actually serves — use `tools/repin-registry-entry.mjs`. The generator will not do
  it for you, by design.
- `pnpm check-published-bytes` is the network-side proof that the pins are right.
  Generation stays offline: `scripts/build-index.ts` must never grow a remote-fetch path.

### The tree must be clean

A release from a dirty tree stamps `build-info.json` `dirty: true` and registry entries
`"<sha>+dirty"` / `provisional: true` — published bytes that correspond to **no commit**, which is
how `@adhd/sox-cli@1.2.1` shipped. Two gates now make that unreachable:
`tools/assert-release-tree-clean.mjs` runs first in `release:prepared`, and `build-index` refuses
`--allow-dirty` whenever `SOX_REGISTRY_PUBLISH` is set. Neither has an environment escape hatch.
Commit your work — by explicit pathspec, never `git add -A`, never `git stash`.

Where the bump comes from depends on the path:

| Path | What versions the packages |
|---|---|
| CI (normal) | `@changesets/action` opens a "Version Packages" PR; merging it runs `version`. The follow-up run calls `release:prepared` to publish. |
| Local manual release | You run `changeset version` yourself, **after** the gates pass and immediately before `release:prepared`. |

So a local release is two deliberate steps, not one. Gates → `version` → publish. Once you have
versioned, do **not** try to make `changeset status` or `cascade-plan` green again — they
structurally cannot pass. Use the post-version verification recipe below instead.
`check-changeset-surface` must pass: it is the gate CI runs on the publishing run.

**Never hand-edit the `version` field in a `package.json` either.** Changesets owns version +
changelog together; a hand bump changes the field `changeset publish` sweeps on (see "The sweep
set" below) without producing a changelog entry, and a later `changeset version` run has no way to
know the bump already happened — it will bump again on top of your hand edit. If a version needs
to change, write a changeset (`pnpm changeset add`) and let `changeset version` apply it.

*(Observed live on 2026-09-04: a session ran `changeset version` early, and all three gates read as
catastrophic failures for a release that was in fact correct and safe.)*

---

## Local dry-run (prove before the one-way door)

Run these **with your changesets still pending**:

```bash
npx nx affected -t build,lint,test --base=origin/main   # C3 gate
pnpm run check-publishable                    # structural 404 gate (workspace:*/@adhd-runtime-dep)
pnpm run check-changeset-surface              # BL-460: dist/*.d.ts vs. last-published, no silent surface drift
pnpm changeset status                         # review pending bumps
```

> Do **not** use `npx nx run-many -t build,lint,test` — a repo hook rejects it. Unscoped `run-many`
> expands to the full workspace task graph (486-541 tasks for a ~15-package changeset) and has
> caused resource-contention failures. Use `nx affected` with an explicit `--base`.

`changeset publish --dry-run` **DOES NOT EXIST** (`@changesets/cli@2.31.0` has no such
flag). `node tools/release-publish.mjs --dry-run` lists the publish set; prove it as well with:

```bash
pnpm run cascade-plan                         # computes + cross-checks the exact republish set
npm pack --dry-run --json                     # per package dir being published: tarball proof
bash scripts/acceptance/clean-room-smoke.sh   # verdaccio clean room: G1 + G2 (memory_ping)
```

Run it **with no arguments** as the default. With no `--package`, it auto-detects the target set
from every package named across pending `.changeset/*.md` frontmatter — the same set `changeset
status` would bump — and cross-checks the static dependency-graph closure against it.

`--package <name>[,<name>...]` scopes the check to one package's own closure instead
(`pnpm run cascade-plan -- --package <name>` — `pnpm run` needs `--` before `--package` or pnpm
swallows the flag itself; the first positional arg is the scan ROOT, not the target — see
`scripts/cascade-plan.ts`'s own Usage docstring). Use it only when you deliberately want one
package's closure in isolation. **With more than one pending changeset, scoping to a single
package will report FAIL by construction** — the changesets-computed closure covers every
package named across *all* pending changesets, while the static walk from one `--package` target
only ever covers that target's own closure, so they disagree on every other pending package. That
disagreement is not a hazard; it is the inevitable result of comparing a one-package view against
an all-changesets view. Do not investigate it as a defect — rerun with no target.

Don't hand-derive the republish set — BL-452: a human deriving it by hand is exactly how an
under/over-scoped publish set goes out unverified.

The **canonical gate** is the clean-room smoke (no repo checkout, isolated HOME): `npm i -g
@adhd/sox-cli` → `soxe --version`/`search` (G1), `soxe install sox-memory-bundle` resolving every
member from the registry with native deps (G2), `memory_ping` → `{ ok:true, artifact:"sha256:…" }`.

### The sweep set: measure it, don't assume it

`changeset publish` ships **every** workspace package whose local `package.json` version differs
from npm — not just the ones with changesets. That is how an unrelated package ships as a side
effect (it happened live with `sox-memory-core` 0.2.1→0.3.0 on 2026-07-16).

The sweep keys on the **version field only**. It does *not* look at `.d.ts` drift, changesets, or
git history. So measure it directly — this works in **any** state, including after
`changeset version` when `cascade-plan` cannot run:

```bash
python3 - <<'EOF'
import json,subprocess,glob,os
for pj in sorted(glob.glob('**/package.json',recursive=True)):
    if 'node_modules' in pj or '/dist/' in pj: continue
    try: d=json.load(open(pj))
    except: continue
    n=d.get('name','')
    if not n.startswith('@adhd/') or d.get('private'): continue
    v=d.get('version')
    r=subprocess.run(['npm','view',n,'version'],capture_output=True,text=True)
    npmv=r.stdout.strip() if r.returncode==0 else '404 (first publish)'
    if npmv!=v: print(f'SHIPS: {n}  {npmv} -> {v}   ({os.path.dirname(pj)})')
EOF
```

Everything it prints will publish. Everything it doesn't print will not. Confirm that list is
exactly what you intend **before** opening the one-way door.

### A `check-changeset-surface` FAIL is not automatically a publish hazard

The gate fails for a changed surface unless a pending changeset names the package, or the local
version is unpublished and `CHANGELOG.md` has its entry. Code committed after `changeset version` fails it too (add a
changeset and version again), as does a shallow clone, where that cannot be checked, or a registry lookup error.
The two remaining cases look alike in the output and have opposite urgency:

- **Version bumped, no CHANGELOG entry** → the package *will* ship. Real hazard: it is about to
  publish a surface change that nothing records. Add a changeset.
- **Version matches npm** → the package will *not* ship (it is not in the sweep set). This is the
  commoner case and means something different: committed public-surface changes that have **never
  been released**, so npm consumers are compiling against stale type contracts. Real defect, but a
  backlog item, not a release blocker.

Cross-reference every surface FAIL against the sweep-set script above before deciding which it is.

### `dist/package.json` is a stale build artifact — it is not what ships

Publishing happens from the **package root**, not from `dist/`: every package declares
`"files": ["dist"]`, so `npm`/`pnpm publish` reads the package's own root `package.json` (name,
version, `main`/`exports`, dependencies) and packs the `dist/` directory as content alongside it.
The root `package.json` is never copied into `dist/` at publish time — whatever
`dist/package.json` happens to contain is irrelevant to the tarball.

That matters because the `build` target's Nx `inputs` do not include `package.json` (only
`src/**/*.ts` and `tsconfig.lib.json`), so a version bump alone does not invalidate the cache entry
that produced the existing `dist/package.json` — it can sit at an older version than the real
`package.json` indefinitely, through any number of rebuilds and even `nx reset`. Seeing an old
version in `dist/package.json` after a bump is expected, not a sign the build is broken and not a
sign the publish will ship the wrong version. Verify what will actually ship with `npm pack
--dry-run --json` from the package root (see above) — that reads the tarball manifest, not
`dist/package.json`.

---

## Publish to PUBLIC npm (irreversible — a published version can never be replaced)

Run from a clean checkout of `main` (a worktree bakes absolute paths); the registry is regenerated
by `release:prepared` below:

```bash
npm whoami                                     # @adhd scope
node tools/release-publish.mjs --check         # passkey approval ready

# 1. VERSION — only now, with every gate above already green. This is the step
#    the "Version Packages" PR performs in CI; locally you run it yourself.
#    It consumes .changeset/*.md, bumps package.json + writes CHANGELOG entries.
pnpm exec changeset version
git add -u && git commit -m "chore: version packages"

# 2. PUBLISH — release:prepared is the publish half only; it does NOT version.
pnpm install                                   # lockfile + workspace links follow the bumps
pnpm run release:prepared                      # clean-tree gate → portable registry → build CLI → re-hash CLI → publish
SOX_REGISTRY_PUBLISH=npm pnpm run build-index  # rewrite registry sources → npm-package: (portable, 0 file://)
pnpm run check-published-bytes                 # every npm-package: row vs the bytes npm now SERVES
git add registry/index.json && git commit -m "chore: portable registry after publish"
```

Skipping step 1 does not fail safe: `changeset publish` would run against unbumped versions and
npm rejects a republish of an existing version ("cannot publish over previously published
versions"), leaving a partially-released cascade.

If `changeset version` was already run (see the ordering warning above), the remaining half is just
`pnpm install && node tools/release-publish.mjs` — do not re-run `version`, and do not try to
re-satisfy the pre-flight gates.

In CI this is automated by `.github/workflows/release.yml`: the "Version Packages" PR → on merge,
`pnpm release:prepared` publishes all changed packages and the portable registry is committed back.

After publish, perform the **BL-65 repoint** (see BACKLOG BL-65): point `.mcp.json` /
`~/.claude.json` `mcpServers.memory-server.command` at the installed `soxe`, install
`sox-memory-bundle` from npm, one final reconnect — so a repo build never touches the live server.

---

## Post-publish checklist

Changesets printing `success packages published successfully` and creating git tags is **not**
proof the bytes are on the registry. Verify against npm itself.

- [ ] **Registry actually serves it.** `npm view` reads through a cache that can lag a publish by
      tens of seconds — and a stale hit is indistinguishable from a failed publish. Query the
      registry directly and wait for it rather than concluding the publish failed:
      ```bash
      until curl -s https://registry.npmjs.org/@adhd%2f<name> | grep -q '"<version>"'; do sleep 10; done
      ```
- [ ] **Allow for npm's processing delay.** npm can answer a publish with `202` ("may take a few minutes to become
      available"): versions and tarballs then appear one by one, usually within about five minutes, and 25 minutes has
      been seen. Until they do, `check-published-bytes` errors on a tarball `404`. Wait and rerun the check. Do not
      publish again: npm refuses with `E409 Cannot publish over previously staged version`.
- [ ] **The published tarball is correct** — not the local `dist/`. Fetch and inspect what
      consumers will actually get:
      ```bash
      cd "$(mktemp -d)" && npm pack @adhd/<name>@<version> && tar xzf *.tgz
      grep -c '<expected-symbol>' package/dist/index.js   # the shipped JS, not just .d.ts
      node -p "JSON.stringify(require('./package/package.json').dependencies)"  # no 'workspace:' left
      ```
      A symbol present only in `.d.ts` is a broken publish that type-checks.
- [ ] `npm view @adhd/<name>` shows the new version as `latest`.
- [ ] `registry/index.json` sources are `npm-package:` (zero `file://`, zero `/Users/`).
- [ ] Clean-room smoke green against the real registry.

---

## Troubleshooting

| Error | Fix |
|---|---|
| `changeset status` exits 1 with "no changesets were found" | Expected if `changeset version` already ran — it consumed them. Do not add changesets to silence this; see the gate-ordering section. |
| `cascade-plan: FAIL — closures disagree` naming the package you just versioned | Same cause. `cascade-plan` cannot run post-`version`; use the sweep-set script instead. |
| `cascade-plan: FAIL — closures disagree` naming *other* pending packages, run with `--package <one-target>` | Not a hazard — with multiple pending changesets, scoping to one package guarantees disagreement by construction. Rerun with no arguments (`pnpm run cascade-plan`). |
| `check-changeset-surface` FAIL on a package whose version already matches npm | Not a release blocker — it is unreleased surface drift. File it; do not fabricate a changeset to turn the gate green. |
| `nx run-many` rejected by a hook | Use `npx nx affected -t <target> --base=<ref>`. Unscoped `run-many` expands to the whole workspace. |
| Publish reported success but `npm view` shows the old version | npm's processing delay (see the post-publish checklist) or registry read-cache lag. Poll `https://registry.npmjs.org/<url-encoded-name>` directly before concluding it failed. |
| `check-published-bytes` reports a tarball `404` right after a publish | npm is still processing it. Wait a few minutes and rerun; do not republish. |
| `404` on `@adhd/sox-<pkg>` during install | The package is unpublished; publish it (the `check-publishable` gate catches the structural case). |
| `check-publishable` reports an unpublished pkg is a `workspace:*` RUNTIME dep | Publish it — but first confirm it is genuinely a runtime dep by reading the consumers' imports. Move to `devDependencies` **only** if nothing imports it at runtime. |
| `check-publishable` reports an EXACT pin on an internal `@adhd/sox-*` dep | Change `workspace:*` → `workspace:^`. Exact pins freeze the dep while siblings float forward, resolving two copies of a stateful runtime (BUG-BACKLOG-TELEMETRY-001). |
| `ERR_PNPM_CANNOT_RESOLVE_WORKSPACE_PROTOCOL` | Run `pnpm install` so the workspace dep is linked before `pnpm publish`. |
| Registry `source` still `file://` after publish | Run `SOX_REGISTRY_PUBLISH=npm pnpm run build-index`. |
| `EPASSKEY` | A publish approval failed; see [Passkey approval](#passkey-approval-local-publishes). |
| `EOTP` / `E401` | Locally: publish through `node tools/release-publish.mjs`, after `npm login` (confirm `@adhd` scope). CI: check the automation token. |
| Some packages missing after `pnpm -r publish` to verdaccio | Parallel publish races verdaccio — publish per-package sequentially (the smoke script does this). |
