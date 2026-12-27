# Browser compatibility and demo checks

Use a clean checkout and installed browser dependencies. Run these tests from the project root. Fixtures use a static page on loopback. Playwright or Puppeteer passes the invitation and answer between independent browser processes. No pairing service runs. The test driver needs the page assets on disk. A deployed app must bundle or cache its assets for offline startup and serve them in a secure context. Plain HTTP on a LAN address may lack camera, microphone and Web Crypto APIs.

## Browser matrix

```sh
npm ci
npm run demo:build
npx playwright install --with-deps chromium firefox webkit
node tests/platform.mjs
node tests/access.mjs
```

These Linux x64 checks use Chromium and Firefox launch preferences to expose host candidates and Playwright WebKit's temporary microphone permission with a simulated device. Each track stops immediately. The test does not rewrite ICE addresses. See the [default privacy settings comparison](../tests/README.md#optional-browser-privacy-comparison) before interpreting the results.

Each browser first exercises seven device API failures. The harness temporarily removes Worker, MediaRecorder, OfflineAudioContext or mediaDevices and injects a denied permission at getUserMedia. The expected error is `unsupported` for missing capabilities and `rejected` for denied access when capture is supported. A failed camera attempt must leave no attached stream. The original APIs are restored. Pairing by URL must still succeed. All endpoints then verify their exact peer sets, broadcast messages, echo RPCs to all other participants, a 262145-byte file per sender to its next neighbour, three PCM frames per peer and zero open connections or channels on leave.

| Browser processes | Result |
| --- | --- |
| Two Chromium 161.0.8219.4 | Passed |
| Two Firefox 162.0.1 | Passed |
| Two WebKit 27.2 | Passed |
| Chromium, Firefox and WebKit together | Passed |
| Chrome for Testing Stable 159.0.8154.112 and Beta 161.0.8219.4 | Passed |
| Mozilla Firefox 153.9.0esr and Chrome for Testing Stable | Passed |

WebKit 27.2 lacked MediaRecorder in this environment. Acoustic capture reported `unsupported` before requesting permission. This does not establish support for physical Safari, iOS or Android. Stable and beta used separate official headless shells. The beta version matches Playwright's Chromium version. ESR used the official Linux build via WebDriver BiDi.

## Optional packages outside the project

Download Linux x64 [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) headless shells and [Firefox ESR](https://www.mozilla.org/firefox/enterprise/). Set the paths to the extracted executables. The extra tooling is isolated from package consumers.

```sh
export PEER_NETWORK_TOOLS="$(mktemp -d)"
npm install --prefix "$PEER_NETWORK_TOOLS" --ignore-scripts --save-exact axe-core@4.14.1 puppeteer-core@26.3.0
export CHROME_STABLE=/path/to/stable/chrome-headless-shell
export CHROME_BETA=/path/to/beta/chrome-headless-shell
export FIREFOX_ESR=/path/to/firefox/firefox
node tests/platform.mjs stable,beta esr,stable
node tests/access.mjs
```

## Demo regression checks

The keyboard trial failed before the fix. Enter after pasting a return answer dispatched the button for a new invitation, cancelled the existing offer and left both endpoints disconnected. Enter now applies the answer to an outstanding offer. Enter in the read-only outgoing field does nothing.

The built demo check also sends a 512-character unbroken message and transfers a file with a 119-character name. It checks overflow at 1280 and 320 CSS pixels with 16 px root text, then 768 and 320 CSS pixels with 32 px root text. The long filename previously overflowed the page and enlarged peer statistics overflowed at tablet width. Both now wrap. Keyboard focus can reach the scrolling message history. Optional axe-core scans found no remaining violations under the selected WCAG A/AA tags on the initial, invitation and connected screens. These geometry and automated accessibility checks do not replace manual zoom, screen reader or touch trials.

## Docker repeat

A Linux x64 runner with the same Playwright browsers and compatible system dependencies can repeat the matrix in a disposable container. The host test used Debian 13 browser libraries with a Debian Node 22 image. Use only a trusted checkout and trusted host libraries. Additional shared objects referenced by absolute symlinks in a browser cache must also be mounted read-only at the same path. Our initial WebKit launch failed before the test because its cached HarfBuzz ICU symlink pointed outside the container.

```sh
docker run --rm --shm-size=512m --memory=3g \
  -e LIBGL_ALWAYS_SOFTWARE=1 -v /usr/share/glvnd:/usr/share/glvnd:ro -v /usr/share/drirc.d:/usr/share/drirc.d:ro \
  -v /usr/libexec:/usr/libexec:ro -v /etc/fonts:/etc/fonts:ro -v /usr/share/gstreamer-1.0:/usr/share/gstreamer-1.0:ro \
  -e PLAYWRIGHT_BROWSERS_PATH=/pw -e PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1 \
  -v "$HOME/.cache/ms-playwright:/pw:ro" -v "$PWD:/app:ro" -w /app \
  -v /usr/lib/x86_64-linux-gnu:/usr/lib/x86_64-linux-gnu:ro \
  -v /usr/share/glib-2.0:/usr/share/glib-2.0:ro -v /usr/share/mime:/usr/share/mime:ro \
  -v /usr/share/fonts:/usr/share/fonts:ro \
  node:22-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63 \
  node tests/platform.mjs
```

All four groups passed across runs. WebKit additionally required the EGL vendor manifests and software rendering. On this host the absolute cache symlinks needed a read-only mount of /workspace/libs/usr/lib/x86_64-linux-gnu at the same path. Each group uses separate browser processes inside one network namespace. The [network lab](network-lab.md) covers Chromium in two independent containers.
