# Contributing to Aster

Thanks for helping. The most useful thing you can send is a bug report with what you
did, the store or emulator involved, your controller, and the log
(`%LOCALAPPDATA%\Aster\Logs\aster.log`). Have a quick look through it first and remove
anything you would rather not share.

## Pull requests

- `npm run dev` runs the interface in a browser with a sample library; most interface
  work needs nothing else. Changes that touch scanning, launching or the stores need a
  Windows machine to test.
- Every screen has to work with a controller alone, and look right in both themes.
- New text goes through `t()` and needs its translations.
- Before opening a PR: `npm run build` and `cargo test --manifest-path src-tauri/Cargo.toml`.

## Releasing

`.github/workflows/release.yml` builds the Windows installer and puts it on a new release:

- a pull request builds the same installer and stops there — that is the check, and the installer is
  attached to the run (14 days) so it can be tried;
- a tag named after the version in `package.json` (`v1.2.0`) builds it too and leaves a **draft**
  release; the tag and `package.json` have to agree, because the MSI carries the version and Aster
  Setup refuses one that disagrees;
- publishing is a click on the draft, or a hand-started run with *Publish* ticked (it fills in the
  draft that is already there);
- the release gets `Aster-Setup.exe` (the standalone setup, compiled by
  `src-tauri/setup/Build.ps1` from the MSI), the MSI itself, and `SHA256SUMS.txt`.

The Cemu TV-frame package (`work/package-resources/CemuReady-2.6`) is built locally from a pinned
Cemu and is not in the repository. A run without it builds the installer without it — Cemu games
start the stock emulator — and the run's summary says so; with it in place, the package goes in as
usual. Everything else the bundle needs (the binaries in `src-tauri/resources` and `src-tauri/lib`)
is committed.

`src-tauri/src/youtube_proof.js` — the script the hidden page runs to prove a play comes from a real
web page — is in neither the repository nor upstream. `src-tauri/build.rs` copies it into the build
when it sits next to `youtube_proof.rs` and writes an empty script when it does not; an empty script
means Aster skips that route and YouTube audio plays the way it does without a proof.

## License of contributions

Aster is licensed under GPL-3.0-or-later. By submitting a contribution you agree that it
is licensed under the same terms.
