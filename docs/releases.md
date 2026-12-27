# Releases and rollback

Distribution uses GitHub. The workflow never publishes to the npm registry. The 0.x series is experimental. Use patch versions for compatible fixes and a minor version for breaking changes during 0.x. Document changes in interoperability and migration steps.

1. Review the [room API](../dist/index.d.ts) and [types](../dist/types.d.ts), security findings, protocol compatibility and current test evidence. Choose an unused version above the previous release. Run `npm version X.Y.Z --no-git-tag-version` with that version. Move the relevant changelog entries under a new `## X.Y.Z` heading immediately below Unreleased.
2. Follow [CONTRIBUTING.md](../CONTRIBUTING.md). Use a clean checkout. Push and verify the main CI run including Pages. A push alone never creates a tag.
3. In Actions → CI → Run workflow choose main and enter the matching `vX.Y.Z` as release_tag. Leave both optional test switches off for the normal suite. A blank release_tag runs checks only.
4. The workflow checks both manifests and the latest changelog entry, runs package, browser and native checks, compares the downloaded ZIP and tarball against one another and their compiled code against the build, verifies SHA-256, rejects existing tags and checks that main still points to the tested commit. Only the release job can write repository contents. It creates a GitHub Release with the tarball, ZIP and SHA256SUMS. Versions beginning with 0 are marked as prereleases.
5. In an empty directory download the assets with `gh release download vX.Y.Z -R hydra-mesh/peer-network`. Run `sha256sum -c SHA256SUMS` before installing the tarball. Checksums detect corruption. Verify the release origin separately.

For a regression, pin the previous known-good commit or archive, check wire compatibility on both ends and issue a new patch. Revert the affected change on main to roll Pages back through CI. If upload fails after tagging, inspect the tag and assets before recovery. Never move a published tag.

## Local distribution rehearsal

Use a fresh checkout of the candidate commit. This sequence creates local archives without a tag or publication. It assumes Node, npm, Git, ZIP tools and GNU coreutils on Linux. Install Playwright Chromium before the consumer test.

```sh
set -eu
npm ci --engine-strict --ignore-scripts
npm run test:package
npm run test:release
sh scripts/archive.sh
(
  cd artifacts
  sha256sum -c SHA256SUMS
  mkdir tar unpacked
  tar -xzf ./*.tgz -C tar
  unzip -q ./*.zip -d unpacked
  diff -qr tar unpacked
  diff -qr ../dist tar/package/dist
  for f in LICENSE THIRD-PARTY-NOTICES.md README.md package.json; do
    cmp "../$f" "tar/package/$f"
  done
)
PEER_NETWORK_ARCHIVE="$(realpath artifacts/*.tgz)" npm run test:consumer
```

The package check compares a fresh compilation with tracked distribution files before any local rebuild can mask a stale file. Check the three public entry points and the decoder worker. The archives ship the MIT license for the library and separate third-party notices. Reconcile those notices with the actual bundled modules when dependencies change. For example, the pinned ZXing release reports MIT in its manifest but includes Apache 2.0 terms in its license and the Reed–Solomon source headers. Preserve those upstream notices when redistributing the demo or a bundle.

A development manifest can have a version while the changelog contains only Unreleased. The command below must reject that state. It must succeed and print the intended public notes after the version and changelog are prepared.

```sh
node scripts/release.mjs "v$(node -p 'require("./package.json").version')"
```

## Verifying origin after publication

Record the manually reviewed commit and the successful release workflow run ID separately from the downloaded assets. Supply the chosen version tag, full commit SHA and release run ID in the environment. Compare the release tag with the exact source revision and check that the run was a manual dispatch from main. The separate push run is the one that deploys Pages.

```sh
set -eu
repo=hydra-mesh/peer-network
: "${TAG:?}" "${SHA:?}" "${RUN_ID:?}"
test "$(gh api "repos/$repo/commits/$TAG" --jq .sha)" = "$SHA"
test "$(gh run view "$RUN_ID" -R "$repo" --json headSha,event,headBranch,conclusion,workflowName \
  --jq '[.headSha,.event,.headBranch,.conclusion,.workflowName] | join(" ")')" = "$SHA workflow_dispatch main success CI"
test "$(gh run view "$RUN_ID" -R "$repo" --json jobs \
  --jq '.jobs[] | select(.name == "release") | .conclusion')" = success
```

Compare the two archive checksums with the distribution artifact from that run while it is available. These checks rely on GitHub and the selected repository's access controls. The current workflow produces no signed build attestation. Do not claim independent provenance based on checksums published beside the archives.

Before declaring production readiness, record differences from previous clients, unresolved failures, agreed support limits and the device and endurance evidence in [issue #5](https://github.com/hydra-mesh/peer-network/issues/5). The [rolling upgrade exercise](mutations.md) covers two serverless revisions using new pairings. It cannot establish compatibility with the earlier hosted protocol.
