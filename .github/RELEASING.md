# Release runbook

## Normal release

Release from a reviewed commit on `main` by creating and pushing a new semantic
version tag such as `v0.18.4`. A tag push normally starts the Release workflow
that publishes binaries, Homebrew formulae, and container images. If the push
event was missed, run **Release** from `main` and enter the existing tag in
`tag`; do not delete, move, or recreate the tag. Recovery uses the current
release policy, resolves the exact tagged commit, and runs the same tests and
vulnerability gate before any publishing. A stable tag must be contained in
the default branch. All builds, version metadata, and image labels use the
verified tag and commit, not the workflow's `main` ref.

Private macOS/Windows installers use the separate **Desktop release** workflow.
Run it from `main` with the same existing tag; pushing a tag does not start it.
It scans the tagged source with the latest Go 1.26 patch before packaging and
preserves signing/notarization checks. Starting a workflow is not confirmation
that its assets or images are available; wait for the publishing jobs before
running a deployment.

Before creating the tag, add the same base version to the changelog in all four
locale files under `apps/web/features/landing/i18n/`. For example, the stable
tag `v0.4.82` requires a `0.4.82` entry in `en.ts`, `ja.ts`, `ko.ts`, and
`zh.ts`. Prerelease tags do not require these product notes because the final
summary is prepared for the stable release. Run
`node scripts/check-release-changelog.mjs v0.4.82` locally to verify it.

A test or beta release does not have to originate from `main`; only a stable
release does. Each named deployment workflow uses the selected tag as its image
version, so release preparation does not maintain a second version list.

The verification job requires those changelog entries for stable releases,
then runs the Go tests and `govulncheck` before any publishing job starts. The
stable changelog check and vulnerability checks are fail-closed by default.

For a stable tag, GitHub Release notes are generated automatically from every
non-merge commit between the previous stable tag and the new stable tag. Beta
and release-candidate tags are deliberately excluded as comparison bases. Both
the CLI and private desktop publishers apply the same generated body, so a
retry or a different job completion order cannot leave a partial changelog.
The localized entries above remain the curated product summary shown inside
MissionOS; they are not used as the complete GitHub Release audit trail.

## Test / prerelease release

To distribute a build to selected testers without showing it on the public
download page, use a semver prerelease tag such as `v0.4.70-beta.1`:

1. Start from the version after the latest stable release on the branch being
   released. If `v0.4.85` is already stable, the next preview line is
   `v0.4.86-beta.1`, followed by `v0.4.86-beta.2`; never create another
   `v0.4.85-beta.*` tag. The release checks reject a prerelease whose base
   version is not newer than the latest stable tag **on that branch's history**,
   so tags from an upstream mirror that this line never shipped do not gate it.
2. Create and push the tag from the reviewed commit. Beta and test tags may
   point to a non-`main` branch; the eventual stable tag must point to the
   reviewed commit on `main`.
3. The release workflows mark tags containing a suffix (`-beta.1`, `-rc.1`,
   etc.) as GitHub **Pre-release** and do not mark them **Latest**.
4. Deploy the staging private environment first with the
   `Deploy Multica Staging` workflow. Select the release tag under **Use
   workflow from**; that tag is also the image version. Then let desktop
   prerelease builds point their API, Web, and WS endpoints at that staging
   backend.
5. Give testers the direct GitHub Release URL. Do not add the URL to the
   website or stable install instructions.
6. Testers can download the CLI archive and run `missionos version` (or the
   compatible `multica version`) against the normal server.
7. After validation, create the corresponding stable tag (for example
   `v0.4.70`). That stable release becomes **Latest** and is then picked up by
   the website and automatic update checks.

The repository is public, so this is a visibility/channel separation rather
than access control: anyone who obtains the prerelease URL can still download
its assets. Do not put secrets or production-only data in a prerelease build.

## Deployment environment policy

All three deployment workflows derive the immutable image tag from GitHub's
**Use workflow from** selection. Select the version tag once and run the
workflow; there is no separate image-version field. Branches, `latest`, commit
SHA tags, release candidates, and other unsupported suffixes are rejected
before the workflow connects to a deployment host.

After readiness and permission-policy checks pass, the shared deployment workflow
verifies both running image references and IDs, then atomically saves the selected
`MULTICA_IMAGE_TAG` in the target directory's `.env`, preserving its permissions
and other settings. It rechecks Compose image resolution without the temporary
shell override. A healthy container alone is not proof of the correct version.
Do not print or back up the full `.env` into logs or repository files.

Existing immutable release tags retain their original workflow implementation.
When deploying a tag created before this safeguard, explicitly verify and save
the same image tag on the host after the deployment succeeds. Do not rewrite
an old tag to update its workflow. Before any maintenance that recreates services,
check the saved tag and resolved images; normal container restarts do not change
images, but Compose recreation can select an older saved version.

The manual workflow must exist on the repository's default branch for GitHub to
expose the **Run workflow** button, but the selected release and its application
code do not have to come from that branch. Test and beta deployments may select
tags created from their release branch.

| Workflow | Allowed tags |
| --- | --- |
| `Deploy Multica Production` | Stable only: `vX.Y.Z` |
| `Deploy Multica Staging` | Stable or beta: `vX.Y.Z`, `vX.Y.Z-beta.N` |
| `Deploy Multica Test` | Stable, beta, or test: `vX.Y.Z`, `vX.Y.Z-beta.N`, `vX.Y.Z-test.N` |

Test deployment is intentionally explicit. Publishing the mutable `latest`
images from `main` no longer triggers a test deployment automatically.

Release notes use GoReleaser's GitHub changelog to credit commit authors and
recognized co-authors between the previous and current tags. Keep all commits,
including documentation, tests, and chores, so their authors are credited too.
Squash commits take their message from the PR description, so co-authors are
recognized from the `Co-authored-by:` lines at its end.
Commit-subject `@` characters are separated from the following text with an HTML
comment; only the generated author mentions populate GitHub's Contributors list.

CI and release jobs require Go `~1.27.4`: at least 1.27.4, while accepting
newer 1.27 patches. This security floor is independent of the development
minimum in `server/go.mod`. A plain `1.27.x` can resolve to an older patch
while the `setup-go` version manifest catches up with an official Go release.
When raising the security floor, update all Go workflows and the pinned
Go builder image in `Dockerfile` together so shipped binaries also receive
the fixes.

## Emergency vulnerability-scan bypass

Use the bypass only when `govulncheck` itself or its live vulnerability database
is unavailable, or when maintainers have documented a confirmed false positive
that blocks an urgent release. Never use it to publish a release with an
unresolved reachable vulnerability.

1. Record the reason and maintainer approval in the release issue or pull
   request, and confirm no other release is in progress.
2. In **Settings → Secrets and variables → Actions → Variables**, set the
   repository variable `ALLOW_VULN_BYPASS_FOR_TAG` to the exact release tag,
   for example `v0.18.4`.
3. Re-run the failed Release workflow for that tag. A different tag, an empty
   value, or any typo keeps the scan enabled.
4. Confirm the verification log contains the explicit bypass warning and retain
   the workflow URL in the incident record.
5. Delete `ALLOW_VULN_BYPASS_FOR_TAG` immediately after the release run
   completes. The tag-scoped value prevents a concurrent release with another
   tag from inheriting the bypass.

Every Go binary retains its compiler version in the standard Go build metadata;
use `go version -m <binary>` when auditing a downloaded release artifact.

## Stable release promotion

GoReleaser publishes a public release with `make_latest: false`. Installed stable
clients and CLI entry points that read Latest keep using the previous complete
version while Desktop artifacts are uploading. Homebrew continues to publish
normally because CLI archives are already public; container tags are independent.
The release page and GitHub notifications can show the new release before promotion.

`.github/workflows/promote-release.yml` is the only entry point for changing
Latest. The Linux/Windows Desktop matrix calls it after both builds succeed.
After the manual macOS release has signed, notarized, verified, and uploaded both
architectures, the release-desktop skill dispatches the same workflow:

```bash
gh workflow run promote-release.yml --repo multica-ai/multica --ref main -f tag=vX.Y.Z
```

The workflow uses the reviewed validator from `main`, not executable code from the
requested tag. It serializes promotion globally and only promotes a stable
semantic version newer than the current Latest. Repeating a completed promotion
or finishing an older release after a hotfix leaves Latest unchanged.

The gate checks all six update metadata files (`latest-mac.yml`,
`latest-x64-mac.yml`, `latest.yml`, `latest-arm64.yml`, `latest-linux.yml`, and
`latest-linux-arm64.yml`), their version against the tag, and each referenced
artifact's architecture, upload status, and byte size. It also requires all six
CLI targets in both legacy and versioned archive names plus `checksums.txt`.
macOS update metadata must reference the ZIP; Windows requires EXE and Linux
AppImage. Missing blockmaps do not block promotion. The macOS `afterSign` hook
runs `spctl` and `stapler validate` after notarization and before packaging/upload
for explicit publishing builds. The release skill requires code signing so an
unsigned build cannot skip that hook. These host checks do not run for unsigned
local builds or other platforms. The gate does not download large binaries to
recalculate SHA-512.

Missing or inconsistent assets produce a `waiting` result with a list of blockers
and leave Latest unchanged. This is normal when macOS and CI finish in either
order. The next completed upload path tries again. API/authentication failures
fail the job. Inspect the promotion run result; a successful dispatch only means
the run was queued. If needed, correct the failed upload and dispatch the workflow
again. Do not bypass the gate with a direct `gh release edit --latest`.

Land this workflow on `main` before the first release using `make_latest: false`.
Until promotion succeeds, stable clients stay on the previous version. Existing
clients need no changes to benefit from the release ordering fix; friendly failure
messages and download recovery require the newly shipped Desktop client.

For a faulty release, publish a higher patch version through the same gate.
Do not move Latest backwards: already installed Windows arm64 clients predating
the downgrade guard may install the older binary. Removing `make_latest: false`
reintroduces the incomplete-release window and is not a version rollback.
