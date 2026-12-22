# PhantomFrame Security Architecture & Responsible Disclosure

This document describes PhantomFrame's defense-in-depth security model, photosensitivity and display-hardware safety guarantees, explicit boundaries of client-side protections, and responsible disclosure guidelines.

---

## 1. Defense-in-Depth Architecture

PhantomFrame intentionally avoids relying on any single browser feature. Protection is layered across five independent boundaries:

1. **Server-Side Optical & Forensic Preparation (`@phantomframe/server`, `@phantomframe/perception`)**
   - Source imagery is never served as a static `<img>` URL or plain PNG/JPEG response.
   - Before share splitting, a **persistent invisible spatial forensic watermark** tied to the ephemeral session ID (`embedForensicWatermark`) is embedded into the base linear-light image $L'$.
   - The server splits $L'$ into complementary temporal shares in exact linear light, scrambles each share into a per-session `8×8` tile permutation (`scrambleRgbaTiles`), and masks chunks with a session-bound XOR keystream before transmitting over binary WebSocket (`/ws/stream`) or authenticated HTTP fallback (`/api/stream/*`).
   - Naive scrapers hitting `/api/decoy/:assetId.png` always receive a procedural decoy PNG; crawlers touching `/api/honeypot/:token.png` have their IP flagged in `BotGuard` and blocked from future sessions.

2. **Hardened WebGL2 Rendering (`@phantomframe/client-sdk`)**
   - The rendering `<canvas>` is mounted inside a **closed Shadow DOM** (`attachShadow({ mode: 'closed' })`) with `user-select: none`, `-webkit-touch-callout: none`, and `pointer-events: none`.
   - WebGL2 is initialized with `{ preserveDrawingBuffer: false, antialias: false, alpha: false, desynchronized: true }`, ensuring the browser wipes the drawing buffer immediately after compositing.
   - Share buffers and the tile LUT are uploaded straight to GPU textures (`texImage2D`) and their JavaScript `Uint8Array` views are immediately zeroed (`.fill(0)`).
   - **Invariant:** The clean, unscrambled, reconstructed image never exists in JS memory, DOM, `<img>`, Blob URL, Canvas2D, or any single composited WebGL2 frame.

3. **Runtime Blackout Shield & Extraction Guardrails (`@phantomframe/client-sdk`)**
   - `BlackoutShield` immediately blanks the rendering stage on `visibilitychange`, `window.blur`, `beforeprint`, and `PrintScreen` / OS capture hotkey events (with timed cooldown).
   - `installCanvasGuardrails` installs non-configurable traps on `toDataURL`, `toBlob`, `captureStream`, and `gl.readPixels` that return blank/zeroed output or throw `SecurityError`, emitting `TamperEvent` telemetry to `/api/telemetry` and binary WS opcode `0x07 CLIENT_TELEMETRY`.
   - On severe tamper events (`readPixels`, `captureStream`, `headlessDetected`) or when tamper count reaches `>= 3`, the server immediately revokes the session and pushes binary frame `0x06 REVOKE`, blanking the client stage and halting delivery.

4. **Hardware-Backed DRM / EME Path (`@phantomframe/drm`)**
   - Supports MSE + EME playback of per-session AES-128-CTR (`cenc`) encrypted fragmented MP4 loops (`ftyp`, `moov`, `encv`, `sinf`, `tenc`, `pssh`, `moof`, `senc`, `mdat`).
   - Ships production-ready pluggable adapters for **Widevine**, **PlayReady**, and **FairPlay**, plus a zero-dependency **ClearKey** adapter for local verification and automated CI testing.

5. **Per-Session Forensic Attribution**
   - Even if an adversary captures and averages multiple frames (e.g., via OBS or a long-exposure camera), the persistent spatial forensic watermark survives linear-light averaging and can be correlated back to the issuing session (`detectForensicWatermarkScore`).

---

## 2. Photosensitivity (WCAG 2.3.1 / ISO 9241-391) & LCD Vcom Safety

Temporal visual cryptography modulates display pixels across consecutive frames. PhantomFrame treats viewer health and hardware longevity as **hard, non-negotiable invariants**:

- **WCAG-Safe Default Mode:** Applications start in **`chromatic-metamer`** (isoluminant Rec.709 Blue–Yellow S-cone axis, $\Delta Y = 0$, $\alpha_L = 0$) — zero luminance flash and zero saturated-red flash.
- **Automatic `prefers-reduced-motion` Enforcement:** When `matchMedia('(prefers-reduced-motion: reduce)').matches` is true, `SafetyGuard` automatically locks the viewer into **`safe-static`** ($\alpha_L = 0, \alpha_C = 0$).
- **Explicit Opt-In Consent Gate:** Any configuration with `requiresConsentGate(cfg) === true` ($\alpha_L > 0.10$ or `mode === 'zero-leakage-crypto'`) requires explicit user confirmation via a native `<dialog>` Photosensitivity Warning before activation.
- **Refresh-Bucket Luminance Ceilings (`getMaxAlphaLForBucket`):**
  - `60 Hz`: $\alpha_L \le 0.30$ (`zero-leakage-crypto` automatically downgraded below 120 Hz)
  - `90 Hz`: $\alpha_L \le 0.55$
  - `120 / 144 / 240 Hz`: $\alpha_L \le 1.00$
- **Saturated-Red Flash Guard (`redFlashGuard: true`):** Automatically suppresses red-channel luminance modulation whenever $R / (R + G + B + 10^{-5}) \ge 0.75$ (WCAG 2.3.1 General Flash & Red Flash threshold).
- **Automatic Seizure-Band Cutoff:** `RefreshCalibrator` + `SafetyGuard` monitor live frame cadence. If measured refresh falls below **`55 Hz`** or rolling frame drop rate exceeds **`8%`**, a latched cutoff immediately ramps luminance modulation to `0` and engages Safe Static Mode.
- **Emergency Kill-Switch:** Pressing `Escape` (or clicking **Safe Static Mode (Esc)**) instantaneously forces zero temporal modulation.
- **LCD Vcom DC-Balance Protection:** Long-running exact-period even/odd pixel alternation can induce temporary image retention on LCD panels if subpixels experience net DC bias. `ExposureBalancedClock` tracks cumulative per-share exposure error and rotates spatial UV phase jitter (`u_uvJitter`) approximately every 2 seconds to preserve long-term zero-DC polarity balance.

---

## 3. Honest Boundaries of Client-Side JavaScript Guardrails

PhantomFrame is explicit about what client-side JavaScript protections **cannot** guarantee:

- **A determined local attacker controls their browser process.** Using DevTools breakpoints, browser extensions, modified Chromium builds, or OS-level GPU memory inspection, a skilled adversary can hook `requestAnimationFrame`, inspect WebSocket binary frames after decryption, override prototype methods before page scripts load, or dump GPU textures.
- **Role of JS guardrails:** Closed Shadow DOM, `preserveDrawingBuffer: false`, canvas/WebGL traps, and `BlackoutShield` raise the cost dramatically against casual screenshots, browser extensions, DOM scrapers, and standard headless automation — they are **not** a substitute for server-side access control or Hardware DRM.
- **Server-Side Share Generation:** Moving share splitting, tile scrambling, and forensic watermark embedding to the server ensures raw unsplit artwork never traverses the wire or enters browser JS memory.

---

## 4. Hardware DRM vs. Software DRM & ClearKey Realities

The **only** browser mechanism capable of instructing the operating system compositor to black out native screenshots, Snipping Tool, OBS, and `getDisplayMedia()` is an `<video>` element backed by **hardware-enforced EME** (TEE / Protected Media Path / Secure Enclave + HDCP):

- **Hardware Blackout Guaranteed (`hardwareBlackoutGuaranteed: true`):**
  - **Microsoft Edge on Windows** with **PlayReady SL3000** (`com.microsoft.playready.recommendation.3000`)
  - **Safari on macOS (Apple Silicon / T2) and iOS** with **FairPlay Streaming** (`com.apple.fps` / `com.apple.fps.1_0`)
  - **Chrome on Android and ChromeOS** with **Widevine L1** (`com.widevine.alpha`, `HW_SECURE_ALL`)
- **Hardware Blackout NOT Guaranteed (`hardwareBlackoutGuaranteed: false`):**
  - **Desktop Chrome / Firefox (Windows, macOS, Linux)** typically support only **Widevine L3** (`SW_SECURE_CRYPTO`), which decrypts in software and does **not** enforce OS capture blackout.
  - **W3C ClearKey (`org.w3.clearkey`)** delivers plaintext JWK keys in JavaScript and provides **zero** hardware output protection. PhantomFrame includes ClearKey strictly as an open-source reference/CI pipeline and visibly displays `HW Blackout: NOT GUARANTEED` in the Security HUD whenever hardware robustness is absent.

---

## 5. The Analog Hole & Multi-Frame Averaging

- **Multi-Frame Digital Capture (OBS / `ffmpeg`):** Averaging $N$ consecutive frames in linear light mathematically recovers $L'$ by the Talbot–Plateau law. Only Hardware DRM prevents multi-frame OS capture; on non-DRM browsers, PhantomFrame relies on **persistent invisible forensic watermarking** to attribute leaked reconstructions.
- **Physical Cameras:** Fast-shutter cameras ($\le 1/120\text{ s}$) frequently capture degraded individual shares and revealed temporal watermarks (even where Hardware DRM is ineffective). Long-exposure cameras ($\ge 1/15\text{ s}$) integrate light like the human retina — a fundamental law of physics. Persistent forensic watermarking remains active as the attribution layer.

---

## 6. Deployment Recommendations for Production

If deploying PhantomFrame in production:
1. Supply a high-entropy `SESSION_SECRET` (at least 32 random bytes) rather than relying on the ephemeral dev secret.
2. Serve exclusively over **HTTPS / WSS** (required for EME `requestMediaKeySystemAccess()` on non-localhost origins and to protect binary streams in transit).
3. Restrict CORS origins explicitly and deploy behind a reverse proxy with accurate `X-Forwarded-For` handling for `BotGuard` rate limiting and honeypot IP blocking.
4. Keep `allowDiagnosticFreeze: false` (the default) in production deployments; enable it only in controlled demonstrations or diagnostic labs.
5. Configure commercial Multi-DRM license servers (`WidevineAdapter`, `PlayReadyAdapter`, `FairPlayAdapter`) if OS-level screenshot blackout is a hard compliance requirement.

---

## 7. Responsible Vulnerability Disclosure

If you discover a security vulnerability, photosensitivity safety bypass, or cryptographic flaw in PhantomFrame:

1. **Do not** open a public GitHub issue containing exploit details before maintainers have had a chance to investigate.
2. Report privately via GitHub Security Advisories (or email the repository maintainers listed in project metadata) with:
   - Affected package(s) (`@phantomframe/shared`, `@phantomframe/perception`, `@phantomframe/drm`, `@phantomframe/client-sdk`, `@phantomframe/server`)
   - Clear reproduction steps or a minimal Vitest test case
   - Potential security or photosensitivity impact
3. We aim to acknowledge reports within **48 hours** and provide a coordinated remediation timeline for confirmed issues.
