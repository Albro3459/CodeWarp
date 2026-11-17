# node-pty for Linux

panelwarp now uses node-pty 1.2.0-beta.18, which fixes a pty leak in 1.1.0 and ships its own
linux-x64 and linux-arm64 prebuilds. This script still builds 1.1.0, whose `pty.node` doesn't match
the beta's JS (`resize` takes a pixel size there). Use it only if the beta's prebuilds don't run on
an old glibc, after building the same version as `package.json`.

node-pty 1.1.0 has no Linux prebuilds, so this builds `pty.node` for linux-x64 and linux-arm64 (QEMU) on
Rocky Linux 8 (glibc 2.28, VS Code's minimum) in Google Cloud Build, and smoke-tests server.js
with bash on each:

    cp ../../server.js ../../shellRecorder.js . && mkdir -p bundle && echo '<html></html>' >bundle/index.html
    gcloud builds submit --config cloudbuild.yaml --substitutions _BUCKET=<bucket> .

Then copy `gs://<bucket>/out/linux-<arch>/pty.node` to `node_modules/node-pty/prebuilds/linux-<arch>/`
before `scripts/package.sh linux-<arch>`.
