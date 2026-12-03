# Third-party resources

Source we keep beside the simulators as a reference. Nothing here is built into an image or a package;
each folder keeps its own license and notices, unchanged.

| Folder | What | Version | License | Used for |
|---|---|---|---|---|
| `open-rfc/` | [marianfoo/open-rfc](https://github.com/marianfoo/open-rfc): an SDK-free TypeScript client for SAP classic synchronous RFC, with a `node-rfc` compatible surface | tag `v0.2.6` (commit `f673677`, 2026-11-20) | Apache-2.0 (`open-rfc/LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`) | The client the SAP ECC simulator (`apps/sap-ecc`) answers over classic RFC, and the interface Fuuz uses to reach it |

To update `open-rfc`, replace the folder with the source of the new release tag (`gh api repos/marianfoo/open-rfc/tarball/<tag>`),
update the table above, and rerun the SAP ECC simulator's RFC tests.
