# Releases and rollback

Distribution uses GitHub. The workflow never publishes to the npm registry. The 0.x series is experimental. Use patch versions for compatible fixes and a minor version for breaking changes during 0.x. Document changes in interoperability and migration steps.

1. Review the [room API](../dist/index.d.ts) and [types](../dist/types.d.ts), security findings, protocol compatibility and current test evidence. Choose an unused version above the previous release. Run `npm version X.Y.Z --no-git-tag-version` with that version. Move the relevant changelog entries under a new `## X.Y.Z` heading immediately below Unreleased.
2. Follow [CONTRIBUTING.md](../CONTRIBUTING.md). Use a clean checkout. Push and verify the main CI run including Pages. A push alone never creates a tag.
3. In Actions → CI → Run workflow choose main and enter the matching `vX.Y.Z` as release_tag. Leave both optional test switches off for the normal suite. A blank release_tag runs checks only.
4. The workflow checks both manifests and the latest changelog entry, runs package, browser and native checks, compares the downloaded ZIP and tarball against one another and their compiled code against the build, verifies SHA-256, rejects existing tags and checks that main still points to the tested commit. Only the release job can write repository contents. It creates a GitHub Release with the tarball, ZIP and SHA256SUMS. Versions beginning with 0 are marked as prereleases.
5. In an empty directory download the assets with `gh release download vX.Y.Z -R hydra-mesh/peer-network`. Run `sha256sum -c SHA256SUMS` before installing the tarball. Checksums detect corruption. Verify the release origin separately.

For a regression, pin the previous known-good commit or archive, check wire compatibility on both ends and issue a new patch. Revert the affected change on main to roll Pages back through CI. If upload fails after tagging, inspect the tag and assets before recovery. Never move a published tag.
