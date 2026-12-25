# Filen Lite for webOS

Filen Lite is a self-contained webOS web app for LG TVs. It uses the Filen v3 API directly and the browser's Web Crypto API; it does not bundle the desktop/web client, a JavaScript framework, or WebAssembly. Sign-in and file operations require Web Crypto and network access to the Filen API. Login, CORS, and password-derivation failures are shown on the login screen.

## Features

- Sign-in for Filen auth version 2 accounts, including authenticator/recovery codes.
- Browse encrypted folders and file names, preview photos up to 48 MB, and stream audio/video one encrypted chunk at a time.
- Select PSP `.iso`/`.cso` files to connect to the optional authenticated Cloud PPSSPP runner; emulation runs on the runner, not the TV.
- Arrow-key focus navigation and LG Back (461), Escape, and Backspace handling.
- Session credentials and decrypted keys stay in memory and are cleared on sign-out.

Media playback depends on the TV's native Media Source Extensions and codec support. Unsupported formats are reported in the player. Filen Lite does not transcode media.

To configure the optional PSP stream, follow [`cloud-psp-runner/README.md`](../cloud-psp-runner/README.md). The TV streams only emulator frames and audio; game files stay on the ephemeral cloud runner. Runner and Filen credentials are configured as GitHub Actions secrets; only Filen folder and file UUIDs are entered when dispatching a session.

## Package

The GitHub Actions workflow `.github/workflows/build-webos-lite.yml` packages `webos-lite/` with `@webos-tools/cli` on every push and uploads `filen-webos-lite-ipk`. To package locally, install the webOS CLI and run:

```sh
ares-package webos-lite --outdir dist
```

Install on a developer-mode TV with `ares-install -d <device> dist/com.filen.lite_1.0.0_all.ipk`.
