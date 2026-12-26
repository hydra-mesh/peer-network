# Contributing

Use Node 22 or 24 and npm. Run the [development checks](README.md#develop-and-verify). Reproduce bugs with synthetic data, include a regression test and describe any public API, wire format and recovery changes. Follow [SECURITY.md](SECURITY.md) for sensitive reports.

Edit TypeScript in src. Run `npm run build` and review the generated JavaScript and declarations under dist alongside the source. Remove obsolete outputs when renaming modules. Run `npm run test:package` and `npm run test:release`. Keep the lockfile and third-party notices current. Update [the changelog](CHANGELOG.md) for user-visible changes.

The Git consumer installs the current commit. Commit locally before running `npm run test:consumer`. For bounded container and browser checks see [testing](docs/testing.md). Extended stress and endurance are separate manual choices.
