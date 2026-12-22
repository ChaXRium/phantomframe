# PhantomFrame

**Defense-in-depth open-source engine for anti-screenshot and anti-scrape web imagery.**

PhantomFrame combines **linear-light temporal visual cryptography**, **hardened WebGL2 closed-Shadow-DOM rendering**, **per-session scrambled binary streaming**, **persistent invisible forensic watermarking**, and an **isomorphic EME + CENC fMP4 DRM layer** into a modular TypeScript monorepo.

> **Honest Engineering Principle:** PhantomFrame is built with zero security theater. Every layer documents its exact physical, browser, and cryptographic limits — including when hardware OS compositor blackout is *not* guaranteed and why pure software temporal schemes cannot defeat multi-frame video averaging without Hardware DRM + forensic watermarking.

---

## Architecture Overview

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│                         @phantomframe/server (Express + WS)                  │
│  1. Procedural/source artwork + persistent spatial forensic watermark (L')   │
│  2. Exact linear-light share splitting (sRGB EOTF, symmetric gamut clamp)    │
│  3. Per-session 8×8 tile permutation LUT + XOR stream masking + epoch keys   │
│  4. Pure-TS AES-128-CTR (cenc) fMP4 loop packager & ClearKey license route   │
│  5. BotGuard risk scoring, decoy PNGs, honeypot traps & WS 0x06 REVOKE       │
└───────────────────┬───────────────────────────────────────┬──────────────────┘
                    │ Binary WS (/ws/stream)                │ MSE + EME (/api/drm/*)
                    │ or HTTP Fallback (/api/stream/*)      │
                    ▼                                       ▼
┌───────────────────────────────────────────┐ ┌────────────────────────────────┐
│   @phantomframe/client-sdk (WebGL2 Path)  │ │ @phantomframe/drm (EME Path)   │
│ • Closed Shadow DOM + CSS isolation       │ │ • Strict capability probe:     │
│ • preserveDrawingBuffer: false            │ │   PlayReady SL3000 → FairPlay  │
│ • GPU texture upload + JS buffer zeroing  │ │   → Widevine L1 → L3 → ClearKey│
│ • GLSL ES 3.00 tile LUT unscrambling      │ │ • Pluggable provider adapters  │
│ • ExposureBalancedClock + WCAG SafetyGuard│ │ • Pure-TS ISO BMFF CENC tools  │
│ • Canvas traps + Blur/PrintScreen blackout│ │ • Auto-fallback to WebGL2      │
└───────────────────────────────────────────┘ └────────────────────────────────┘
```

---

## Linear-Light Perception Math

Naive sRGB frame averaging washes out shadows and introduces residual ghosting due to Jensen's inequality ($L \approx C^{2.2}$). PhantomFrame performs all optical share decomposition in **exact linear light**:

1. **Exact sRGB EOTF / Inverse EOTF** (`@phantomframe/shared`):
   - `toLinear(c) = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ^ 2.4`
   - `toSrgb(L) = L <= 0.0031308 ? 12.92 * L : 1.055 * L^(1 / 2.4) - 0.055`
2. **Headroom Pedestal Compression**:
   - $L' = \varepsilon + (1 - 2\varepsilon) L \in [\varepsilon, 1 - \varepsilon]$ (default $\varepsilon = 0.06$, or exact $a = \frac{N-1}{2N-1}$ in `zero-leakage-crypto`).
3. **Zero-Sum Talbot–Plateau Invariant**:
   - $\frac{1}{N}\sum_{k=0}^{N-1} L_k(x, y) = L'(x, y)$ with $L_k \in [0, 1]^3$.
   - For $N=2$: $L_0 = L' + \boldsymbol{\delta}$, $L_1 = L' - \boldsymbol{\delta}$.
4. **Exact Symmetric Scalar Gamut Clamp**:
   - Never clamps $L_0$ and $L_1$ independently (which breaks zero-sum cancellation and leaves ghosting). Instead scales $\boldsymbol{\delta}$ by one scalar $k = \min\big(1, \min_c \frac{\min(L'_c, 1-L'_c)}{|\delta_c| + 10^{-6}}\big)$, followed by 1-LSB triangular dithering.
5. **Isoluminant Blue–Yellow Metamer Axis** (Rec.709 $\mathbf{y} \cdot \mathbf{u}_{BY} = 0$):
   - $\mathbf{u}_{BY} = (-0.07782, -0.07782, +1.0)$.
   - Human S-cone critical flicker fusion (CFF) is ~15–20 Hz, allowing smooth 60 Hz fusion with **zero luminance change ($\Delta Y = 0$)** and zero saturated-red flash.

---

## Protection Modes

| Mode | Default Refresh | Shares ($N$) | WCAG Consent Gate? | How It Works |
| :--- | :--- | :---: | :---: | :--- |
| **`chromatic-metamer`** *(default)* | 60 Hz+ | 2 | No ($\alpha_L = 0$) | Isoluminant Rec.709 Blue–Yellow S-cone alternation ($\Delta Y = 0$). Smooth live fusion; strong chromatic distortion on single screenshots. |
| **`spatial-temporal-split`** | 60–240 Hz | 2 | Yes ($\alpha_L > 0.10$) | Server-split shares modulated by a 64×64 zero-local-mean spatiotemporal blue-noise carrier (macro $\sum \Delta Y = 0$ per frame). |
| **`watermark-cancel`** | 60–240 Hz | 2 | Yes ($\alpha_L > 0.10$) | Composes custom anti-screenshot text positively/negatively across phases with symmetric gamut clamping; cancels live, stamps onto single captures. |
| **`zero-leakage-crypto`** | 120 Hz+ | 2, 3, or 4 | Yes | Information-theoretic temporal visual cryptography: every single share is uniform random noise ($a = \frac{N-1}{2N-1}$). Auto-downgrades below 120 Hz. |
| **`drm-loop`** | Any | 1 (fMP4) | No | Streams a per-session AES-128-CTR (`cenc`) encrypted H.264 fragmented MP4 loop via MSE + EME with automatic WebGL2 fallback. |
| **`safe-static`** *(Esc kill-switch)* | Any | 1 | No | Zero temporal modulation (auto-enabled on `prefers-reduced-motion: reduce`). Retains closed Shadow DOM, tile scrambling, canvas traps, and forensic watermarking. |

---

## Hardware DRM / EME Capability Matrix

`@phantomframe/drm` probes `navigator.requestMediaKeySystemAccess()` in strict descending security order and reports an honest `DrmCapabilityReport` including `hardwareBlackoutGuaranteed`:

| Platform & Browser | Key System | Robustness | Reported Tier | OS Screenshot Blackout? |
| :--- | :--- | :--- | :--- | :--- |
| **Edge (Windows)** | `com.microsoft.playready.recommendation.3000` | `3000` / `HW_SECURE_ALL` | `HARDWARE_DRM` | **Yes** (Protected Media Path + HDCP) |
| **Safari (macOS Apple Silicon/T2 & iOS)** | `com.apple.fps` / `com.apple.fps.1_0` | `FAIRPLAY_HW` | `HARDWARE_DRM` | **Yes** (Secure Enclave / CoreDisplay) |
| **Chrome (Android & ChromeOS)** | `com.widevine.alpha` | `HW_SECURE_ALL` | `HARDWARE_DRM` | **Yes** (Android TEE / HW Composer) |
| **Chrome / Firefox (Desktop)** | `com.widevine.alpha` | `SW_SECURE_CRYPTO` | `SOFTWARE_DRM` | **No** (software CDM — OS capture sees pixels) |
| **Any Browser (W3C Local Lab)** | `org.w3.clearkey` | `CLEARKEY_SW` | `CLEARKEY_DEMO` | **No** (JWK demo/CI path — zero TEE blackout) |

Commercial Widevine L1, PlayReady SL3000, and FairPlay deployments require vendor agreements and a commercial license server. PhantomFrame ships pluggable `WidevineAdapter`, `PlayReadyAdapter`, and `FairPlayAdapter` implementations alongside the zero-dependency `ClearKeyAdapter` + pure-TS ISO BMFF CENC packager for local verification.

---

## Quickstart

Requires **Node.js 20+** and **npm 10+**.

```bash
# 1. Install workspace dependencies
npm install

# 2. Run the full Vitest test suite across all workspaces
npm test

# 3. Typecheck and build all packages + the demo showcase
npm run typecheck
npm run build

# 4. Start the anti-scraping server (http://127.0.0.1:3001)
npm run dev:server

# 5. In a second terminal, start the interactive Demo & Attack Simulator (http://localhost:5173)
npm run dev:demo
```

Open `http://localhost:5173` in a WebGL2-capable browser to explore:
- **Protected Viewer Stage**: Switch between sample assets (`observatory`, `blueprint`, `botanical`), all 5 protection modes + Safe Static Mode, live strength sliders, custom temporal watermark text, and blackout/revocation recovery.
- **Security Telemetry HUD**: Real-time display Hz & refresh bucket, frame drop rate & seizure-band cutoff indicator, EME/DRM hardware capability probe, transport mode, session forensic tag, and live tamper event log.
- **Interactive Attack Simulator**:
  - **Simulate Single-Frame OS Screenshot** (side-by-side single-share capture vs. `reconstructLinearAverage` retinal fusion)
  - **Inspect Raw Wire Tiles** (bypasses GPU tile LUT unscrambling to show the scrambled `8×8` grid)
  - **Canvas Extraction Attacks** (`canvas.toDataURL()` & `gl.readPixels()` guardrail traps + live server `0x06 REVOKE`)
  - **Automated Scraper Decoy & CENC fMP4 DRM Inspector** (`/api/decoy/:assetId.png` + `inspectIsoBoxes` box tree)

---

## Server HTTP & Binary WebSocket Endpoints

- `GET /robots.txt` — disallows `/api/` and `/ws/`
- `GET /api/health` — `{ status, activeSessions, blockedIps }`
- `GET /api/assets` — `{ assets: AssetInfo[] }` (`observatory`, `blueprint`, `botanical`)
- `POST /api/session/init` — issues HMAC-SHA256 bound ephemeral `SessionInitResponse` (enforces `BotGuard` risk/honeypot/rate limits)
- `WS /ws/stream?token=<sessionToken>` — 12-byte framed binary protocol (`0x01 HANDSHAKE_META`, `0x02 TILE_LUT`, `0x03 SHARE_CHUNK`, `0x04 WATERMARK_PLANE`, `0x05 ROTATE_EPOCH`, `0x06 REVOKE`, `0x07 CLIENT_TELEMETRY`)
- `GET /api/stream/:assetId/{lut,chunk/:index,watermark}` — authenticated HTTP fallback chunks (`Cache-Control: no-store`, `X-Robots-Tag: noindex, noimageindex`)
- `GET /api/drm/:assetId/loop.mp4?token=...` — per-session AES-128-CTR (`cenc`) encrypted fMP4
- `POST /api/drm/clearkey/license` — verifies session KID and returns W3C ClearKey JWK license
- `GET /api/decoy/:assetId.png` — procedural anti-scraping decoy PNG (never serves real artwork)
- `GET /api/honeypot/:token.png` — flags caller IP in `BotGuard` and returns decoy PNG
- `POST /api/telemetry` — ingests `TamperEvent` records and pushes `0x06 REVOKE` over live WebSocket on severe tamper or threshold breach

---

## Repository & 5-Branch Architecture Map

| Workspace Package | Directory | Feature Branch | Responsibility |
| :--- | :--- | :--- | :--- |
| `@phantomframe/shared` | `packages/shared` | `main` (foundation) | Frozen TypeScript contracts, exact sRGB/linear color math, PRNG, HMAC/XOR crypto, binary WS frame codec |
| `@phantomframe/perception` | `packages/perception` | `feat/perception-engine` | 64×64 zero-mean blue noise, temporal & persistent forensic watermarks, linear-light share splitter, `RefreshCalibrator`, `ExposureBalancedClock`, WCAG `SafetyGuard` |
| `@phantomframe/drm` | `packages/drm` | `feat/drm-eme-module` | Isomorphic EME capability prober, ClearKey/Widevine/PlayReady/FairPlay adapters, pure-TS AES-128-CTR CENC fMP4 packager & ISO box inspector, `MseEmePlayer` |
| `@phantomframe/client-sdk` | `packages/client-sdk` | `feat/webgl2-client-sdk` | Hardened WebGL2 closed-Shadow-DOM renderer, GLSL ES 3.00 LUT shaders, non-configurable canvas guardrails, `BlackoutShield`, `PhantomStreamClient`, `PhantomFrameViewer` |
| `@phantomframe/server` | `packages/server` | `feat/antiscraping-server` | Express + `ws` server, HMAC `SessionStore`, tile permutation pipeline, binary WS streamer, ClearKey/fMP4 routes, `BotGuard`, decoy/honeypot traps, procedural sample assets |
| `@phantomframe/demo` | `apps/demo` | `feat/demo-showcase-docs` | Interactive Vite optical-security lab UI, Photosensitivity Consent Gate, Security HUD, Attack Simulator, `README.md`, `SECURITY.md`, `LICENSE` |

---

## Honest Threat Model

| Attack Vector | Temporal Visual Crypto Alone | + WebGL2 / DRM / Forensic Layers | Honest Reality & Limitations |
| :--- | :--- | :--- | :--- |
| **Single-Frame OS Screenshot** (`PrtSc`, Snipping Tool, `Cmd+Shift+4`) | **Strong** (corrupted share + revealed watermark) | **Very Strong** (Hardware DRM blacks out; temporal protects non-DRM) | 60 Hz chromatic/watermark degrades & stamps capture; 120 Hz+ zero-leakage crypto destroys readability. |
| **Headless Browser & DOM/URL Scrapers** (`curl`, Playwright, Puppeteer) | **Strong** vs single `page.screenshot()` | **Very Strong** (closed Shadow DOM, scrambled tiles, decoy PNG, honeypot IP ban) | An instrumented browser hooking `rAF` + shaders can still capture shares; session binding + forensic watermarking provide deterrence & attribution. |
| **Screen Recording + Temporal Averaging** (OBS / ffmpeg linear mean) | **Defeated** ($\frac{1}{N}\sum L_k = L'$) | **Blocked only by Hardware DRM (PlayReady SL3000 / FairPlay / Widevine L1)** | Pure software temporal crypto cannot stop multi-frame averaging. Persistent invisible spatial forensic watermarks keep leaked averages traceable to the session. |
| **Smartphone Camera (Fast Shutter $\le 1/120$ s)** | **Moderate–Strong** (rolling-shutter share bands + watermark) | **Moderate–Strong** (works even when DRM is bypassed physically) | Depends on display refresh cadence and camera shutter speed. |
| **Smartphone Camera (Long Exposure $\ge 1/15$ s)** | **Defeated (Analog Hole)** | **Defeated for hiding; Traceable via forensic watermark** | Physics limit: any sensor integrating light over the retinal integration window sees what the human eye sees. |

---

## Safety & Accessibility

Photosensitivity safety is enforced at every layer — see [SECURITY.md](./SECURITY.md) for full details on WCAG 2.3.1 / ISO 9241-391 limits, `prefers-reduced-motion`, automatic `<55 Hz` / `>8%` frame-drop seizure-band cutoff, LCD Vcom DC-balance polarity rotation, and the permanent `Escape` Safe Static Mode kill-switch.

---

## License

MIT License — see [LICENSE](./LICENSE).
