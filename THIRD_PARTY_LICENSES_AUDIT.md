# Third-Party Licenses Audit (AGPL-3.0 Compatibility)

Audit Scope: Workspace lockfile and installed packages (`node_modules` and `apps/server/node_modules`) inside `arcolabs/arcops-server` (`661` unique installed packages scanned).

Target Outbound License: **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)**.

## Summary Verdict

**Compatible.** No proprietary, source-unavailable, non-commercial, or AGPL-3.0-incompatible dependency licenses were found among the `661` scanned workspace packages (`0` `UNKNOWN` package licenses).

## Key Package Checks

| Package                                     | Version  | Declared License        | AGPL-3.0 Compatibility | Notes                                                                                        |
| ------------------------------------------- | -------- | ----------------------- | ---------------------- | -------------------------------------------------------------------------------------------- |
| `@cloudflare/kumo`                          | `2.9.0`  | `MIT`                   | Compatible             | Permissive license; compatible with AGPL-3.0.                                                |
| `@xeet/core`                                | `0.1.0`  | `Apache-2.0`            | Compatible             | Permissive license with explicit patent grant; explicitly compatible with GPLv3 / AGPL-3.0.  |
| `ua-parser-js`                              | `2.0.9`  | `AGPL-3.0-or-later`     | Compatible             | Same copyleft family (`AGPL-3.0-only` outbound aligns cleanly with `AGPL-3.0-or-later`).     |
| `dompurify`                                 | `3.4.0`  | `MPL-2.0 OR Apache-2.0` | Compatible             | Both alternatives (`MPL-2.0` and `Apache-2.0`) are compatible with AGPL-3.0.                 |
| `lightningcss` (+ linux binaries)           | `1.32.0` | `MPL-2.0`               | Compatible             | Weak copyleft `MPL-2.0` permits combination under GPLv3/AGPL-3.0 larger works.               |
| `@img/sharp-libvips-linux-x64` / `musl-x64` | `1.3.1`  | `LGPL-3.0-or-later`     | Compatible             | Weak copyleft `LGPL-3.0-or-later` is directly compatible with AGPL-3.0.                      |
| `better-auth` / `@better-auth/*`            | `1.6.23` | `MIT`                   | Compatible             | Permissive.                                                                                  |
| `better-auth-invitation-only`               | `1.0.0`  | `MIT`                   | Compatible             | Permissive.                                                                                  |
| `drizzle-orm`                               | `0.45.2` | `Apache-2.0`            | Compatible             | Permissive.                                                                                  |
| `echarts`                                   | `6.1.0`  | `Apache-2.0`            | Compatible             | Permissive.                                                                                  |
| `mailparser`                                | `3.9.8`  | `MIT`                   | Compatible             | Permissive.                                                                                  |
| `better-sqlite3`                            | `12.9.0` | `MIT`                   | Compatible             | Permissive (legacy import/migration scripts only; not used by live Postgres server runtime). |
| `postgres`                                  | `3.4.9`  | `Unlicense`             | Compatible             | Public domain dedication.                                                                    |

## Full Distribution Breakdown (`661` Unique Packages Scanned)

- `MIT`: `540`
- `Apache-2.0`: `50`
- `ISC`: `30`
- `BSD-2-Clause`: `11`
- `BSD-3-Clause`: `8`
- `MIT OR Apache-2.0`: `4` (`@cloudflare/kv-asset-handler`, `@cloudflare/unenv-preset`, `@cloudflare/workers-types`, `wrangler`)
- `MPL-2.0`: `3` (`lightningcss`, `lightningcss-linux-x64-gnu`, `lightningcss-linux-x64-musl`)
- `LGPL-3.0-or-later`: `2` (`@img/sharp-libvips-linux-x64`, `@img/sharp-libvips-linuxmusl-x64`)
- `Unlicense`: `2` (`isbot`, `postgres`)
- `AGPL-3.0-or-later`: `1` (`ua-parser-js`)
- `MPL-2.0 OR Apache-2.0`: `1` (`dompurify`)
- `BSD-2-Clause OR MIT OR Apache-2.0`: `1` (`rc`)
- `MIT OR EUPL-1.1+`: `1` (`@zone-eu/mailsplit` — MIT option selected)
- `MIT OR WTFPL`: `1` (`expand-template` — MIT option selected)
- `BlueOak-1.0.0`: `1` (`minimatch`)
- `CC-BY-4.0`: `1` (`caniuse-lite`)
- `CC0-1.0`: `1` (`@speed-highlight/core`)
- `MIT-0`: `1` (`nodemailer`)
- `Python-2.0`: `1` (`argparse`)
- `0BSD`: `1`

## Fonts & Third-Party Notices

Covered in `THIRD_PARTY_NOTICES.md`:

- **Beautiful UI** interaction pattern attribution (`MIT`)
- **Montserrat** font software (`OFL-1.1`)
