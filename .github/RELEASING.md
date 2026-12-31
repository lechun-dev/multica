# Release runbook

## Normal release

Release from a reviewed commit on `main` by creating and pushing a new semantic
version tag such as `v0.18.4`. A tag push normally starts the Release workflow
that builds CLI archives and publishes container images and the Helm chart.
Stable CLI archives and checksums go into a draft GitHub Release. Wait for
the CLI job to succeed before starting **Desktop release**. If the push
event was missed, run **Release** from `main` and enter the existing tag in
`tag`; do not delete, move, or recreate the tag. Recovery uses the current
release policy, resolves the exact tagged commit, and runs the same tests and
vulnerability gate before any publishing. A stable tag must be contained in
the default branch. All builds, version metadata, and image labels use the
verified tag and commit, not the workflow's `main` ref.

MissionOS macOS, Windows, and Linux installers use the separate **Desktop release** workflow.
Run it from `main` with the same existing tag; pushing a tag does not start it.
For tags with WorkBuddy support, verification runs the simulated CLI login,
desktop creation flows and Codex and DeepSeek regression tests before any
installer build. Windows x64 also tests login and session recovery natively.
The build scans the verified commit with the latest Go 1.26 patch before
packaging and preserves signing/notarization checks. Starting a workflow is not confirmation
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
and release-candidate tags are deliberately excluded as comparison bases. The
desktop publisher applies the generated body when publishing the verified draft.
The localized entries above remain the curated product summary shown inside
MissionOS; they are not used as the complete GitHub Release audit trail.

## Stable desktop upgrade checks

1. Build one MissionOS distribution in five jobs (one macOS job, two Windows
   jobs and two Linux jobs). Keep the six standard `latest-lechun*` manifests.
   Every stable release also provides two byte-identical Windows aliases
   after validating the originals. Each Windows CPU has one installer.

   | CPU | Legacy request | Current request | Installer |
   | --- | --- | --- | --- |
   | x64 | `latest.yml` | `latest-lechun.yml` | `MissionOS-<version>-windows-x64.exe` |
   | ARM64 | `latest-arm64.yml` | `latest-lechun-arm64.yml` | `MissionOS-<version>-windows-arm64.exe` |

2. NSIS recognizes the legacy per-user installation by its registry identity.
   It reuses the installation directory and runs the old uninstaller in update
   mode. The new installation uses `ai.multica.desktop.lechun`. A directory marker
   at `%APPDATA%\Multica Lechun\.use-multica-profile` keeps an existing `Multica`
   profile in place. Without a migration marker, the stable profile remains
   `Multica Lechun`. If registrations conflict, the old installation is incomplete
   or both profiles exist during migration, stop and back up both before
   resolving the conflict. Never merge credentials or overwrite a profile.
3. The x64 job verifies fresh installation, both pinned historical identities,
   conflict handling, repeated updates, profile selection, shortcuts, version,
   uninstall entries and the new channel. Fixture versions do not select the
   upgrade path. Test an actual update and restart on Windows ARM64 hardware
   (the x64 runner checks the ARM64 PE header only). Check retained login and
   workspace on both architectures. Clients using a different release server
   or with update checks disabled cannot receive these manifests automatically.
4. Verify 12 packages and eight manifests including version, target, SHA-512,
   legacy path and hash. Upload packages and available blockmaps before
   manifests. Verify GitHub sizes and SHA-256 digests and all three CLI archive
   names for each of the six CLI targets. Only a verified newer draft can become
   Latest. A failed draft leaves the previous Latest in place. Retry a failed
   upload using the same build artifacts. Never move a tag or replace a live
   release. Preview retains its own six manifests and uses no migration.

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
6. Testers can download the CLI archive and run `missionos version` against
   the normal server.
7. After validation, create the corresponding stable tag (for example
   `v0.4.70`). Complete the stable CLI and desktop steps above.
   The website and automatic update checks use the verified **Latest** release.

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

The staging host uses the `staging-backend` Compose service and points its web
upstream at `http://staging-backend:8080`. Production and test continue to use
`backend`. A staging backend attached to a shared data network must not also
register the `backend` alias there. Renaming only the container does not remove
the Compose service-name alias. The staging host's base and override files must
use the staging service name, including frontend dependencies; preserve its
existing database connection and named volumes. The deployment workflow writes
its staging permission override separately from the production override.

Tags created before this service-name change retain a deployment workflow that
targets `backend`. Do not use that old workflow against a renamed staging stack;
deploy with the updated policy instead. Existing image tags do not need to be
changed, moved, or recreated for a host-only naming correction.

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

## AMS desktop tag sync

Push a new `vX.Y.Z-beta.N` or `vX.Y.Z` tag from a reviewed commit on GitHub
`main`. **Sync release tag to GitLab** waits for the main mirror and copies the
original tag object using the existing sync environment. Its token needs permission
to create protected version tags. If sync fails, check the mirror and permissions
and rerun the failed job. Never replace a conflicting tag.

For enabled projects, AMS receives the GitLab tag and builds the selected
platforms. Check the AMS automatic build status and build history separately
from GitHub Release jobs. Existing tags, RC tags and branch pushes do not start
new AMS builds. The independent GitHub Desktop release remains manual.
