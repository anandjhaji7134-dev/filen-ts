# On-demand Cloud PSP runner

This workflow downloads one selected Filen ISO/CSO to an ephemeral GitHub-hosted runner, decrypts its Filen chunks there, launches PPSSPP under Xvfb at 960x544 (2x the PSP's 480x272 display size), and sends MJPEG frames plus 48 kHz stereo PCM over an authenticated WebSocket. PPSSPP uses auto-frameskip and native internal resolution. The server drops frames when the WebSocket has queued data, and the TV bounds its audio queue to reduce control and playback latency. A uinput virtual gamepad maps browser controls to SDL. The TV does no emulation or game-file caching.

The session is an interactive GitHub Actions job, not an always-on server. It ends when the TV sends Back, after two minutes without an attached TV client, or at the workflow's six-hour job limit. The runner binds only to loopback; a Cloudflare named tunnel routes its configured hostname to `http://localhost:8080`.

## One-time repository configuration

Add these **Actions secrets** in repository settings:

- `FILEN_EMAIL`, `FILEN_PASSWORD`
- `FILEN_TWO_FACTOR_CODE` (optional; required for accounts that challenge every login)
- `CLOUD_PSP_SESSION_TOKEN` (32-256 URL-safe random characters)
- `CLOUDFLARE_TUNNEL_TOKEN` (the token for a named tunnel configured to route its hostname to `http://localhost:8080`)

Add the `CLOUD_PSP_PUBLIC_URL` repository variable as the HTTPS hostname assigned to that tunnel, for example `https://psp.example.net`. Enter `wss://psp.example.net/stream` and the session token in Filen Lite.

Filen credentials and tunnel/session tokens are deliberately **not** workflow-dispatch inputs: GitHub retains dispatch input values in run metadata. Only folder/file UUIDs are dispatched. Restrict permission to run workflows and protect repository secrets.

## Start a session

In **Actions → Cloud PSP Session → Run workflow**, enter the parent Filen folder UUID and the ISO/CSO file UUID. The job verifies encrypted metadata, size, and extension before downloading; game files are limited to 3 GiB. Wait for the log line that says the session is ready, then select that same file in Filen Lite and connect. The browser checks the selected UUID against the runner session before accepting input.

The workflow pins the PPSSPP v2.0.2 AppImage by SHA-256, uses FFmpeg for capture, and requires the runner's Linux `uinput` device. It does not publish game files or stream tokens as artifacts. The temporary decrypted game file is removed when the session shuts down; GitHub also discards its hosted runner after the job.

## Local checks

```sh
node --test cloud-psp-runner/test.js
node --check cloud-psp-runner/server.js
python3 cloud-psp-runner/test_uinput_bridge.py
```
