import { describe, expect, it } from 'vitest';
import {
  type ShareConfig,
  applyPedestal,
  encodeTileLutRgba,
  generateTilePermutation,
  invertTilePermutation,
  toLinear,
} from '@phantomframe/shared';
import {
  detectForensicWatermarkScore,
  reconstructLinearAverage,
} from '@phantomframe/perception';
import {
  AssetRegistry,
  BotGuard,
  SAMPLE_ASSET_HEIGHT,
  SAMPLE_ASSET_WIDTH,
  SessionShareCache,
  SessionStore,
  prepareProtectedAsset,
  scrambleRgbaTiles,
  unscrambleRgbaTiles,
} from '../src/index.js';

describe('tile-pipeline & watermark-free fast pipeline invariants', () => {
  const registry = new AssetRegistry();

  it('pre-caches linearRgb on registered assets', () => {
    const observatory = registry.getAsset('observatory');
    expect(observatory).toBeDefined();
    expect(observatory!.linearRgb).toBeInstanceOf(Float32Array);
    expect(observatory!.linearRgb.length).toBe(SAMPLE_ASSET_WIDTH * SAMPLE_ASSET_HEIGHT * 3);
    expect(observatory!.linearRgb[0]).toBeCloseTo(toLinear(observatory!.rgba[0] / 255), 5);
  });

  it('scrambleRgbaTiles + encodeTileLutRgba + unscrambleRgbaTiles is 100% lossless', () => {
    const observatory = registry.getAsset('observatory');
    expect(observatory).toBeDefined();
    const { rgba, info } = observatory!;

    const grids = [
      { cols: 8, rows: 8 },
      { cols: 16, rows: 10 },
      { cols: 4, rows: 4 },
    ];

    for (const { cols, rows } of grids) {
      const tileCount = cols * rows;
      const perm = generateTilePermutation(tileCount, 0x1234_5678 ^ tileCount);
      const invPerm = invertTilePermutation(perm);
      const lutRgba = encodeTileLutRgba(invPerm, cols, rows);

      const scrambled = scrambleRgbaTiles(rgba, info.width, info.height, cols, rows, perm);
      expect(scrambled.byteLength).toBe(rgba.byteLength);

      // Verify scrambling actually moved pixels (not identity)
      let diffBytes = 0;
      for (let i = 0; i < rgba.byteLength; i++) {
        if (scrambled[i] !== rgba[i]) diffBytes++;
      }
      expect(diffBytes).toBeGreaterThan(rgba.byteLength * 0.5);

      const unscrambled = unscrambleRgbaTiles(
        scrambled,
        info.width,
        info.height,
        cols,
        rows,
        lutRgba,
      );
      expect(Buffer.compare(unscrambled, rgba)).toBe(0);
    }
  });

  it('prepareProtectedAsset runs watermark-free, records serverSplitMs, and recovers clean artwork in linear average', () => {
    const blueprint = registry.getAsset('blueprint')!;
    const width = blueprint.info.width;
    const height = blueprint.info.height;
    const forensicTag = 'PF-TEST1234';

    const config: ShareConfig = {
      mode: 'spatial-temporal-split',
      shareCount: 2,
      alphaL: 0.45,
      alphaC: 0.85,
      epsilon: 0.06,
      tileGrid: { cols: 8, rows: 8 },
      watermarkText: 'IGNORED IN V2',
      safeMode: false,
      redFlashGuard: true,
    };

    const prepared = prepareProtectedAsset(
      blueprint.rgba,
      width,
      height,
      config,
      {
        streamSeed: 0xdead_beef,
        forensicTag,
        epoch: 1,
      },
      { linearRgb: blueprint.linearRgb },
    );

    expect(prepared.shareCount).toBe(2);
    expect(prepared.scrambledShares).toHaveLength(2);
    expect(prepared.tileLutRgba.byteLength).toBe(8 * 8 * 4);
    // Watermark plane allocation is completely eliminated
    expect(prepared.watermarkRgba.byteLength).toBe(0);
    expect(prepared.serverSplitMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(prepared.serverSplitMs)).toBe(true);

    // Unscramble both shares using only the GPU LUT texture
    const unscrambledShares = prepared.scrambledShares.map((share) =>
      unscrambleRgbaTiles(
        share,
        width,
        height,
        prepared.tileGrid.cols,
        prepared.tileGrid.rows,
        prepared.tileLutRgba,
      ),
    );

    // Linear-light Talbot-Plateau average recovers the exact pedestal-compressed image cleanly
    const reconstructed = reconstructLinearAverage(unscrambledShares, width, height);

    let absLinErrSum = 0;
    const pixelCount = width * height;
    for (let i = 0; i < pixelCount; i++) {
      const off = i * 4;
      for (let c = 0; c < 3; c++) {
        const expectedLin = applyPedestal(toLinear(blueprint.rgba[off + c] / 255), config.epsilon);
        const actualLin = toLinear(reconstructed[off + c] / 255);
        absLinErrSum += Math.abs(expectedLin - actualLin);
      }
    }
    const meanLinearAbsError = absLinErrSum / (pixelCount * 3);
    // Without forensic watermark perturbation, linear MAE is pure <=1-LSB quantization (~0.001)
    expect(meanLinearAbsError).toBeLessThan(0.005);

    // Verify forensic CPU watermark pass was NOT executed on the hot path
    const score = detectForensicWatermarkScore(reconstructed, width, height, forensicTag);
    expect(Math.abs(score)).toBeLessThan(0.08);
  });

  it('supports 3-share zero-leakage-crypto with lossless tile LUT and fast LRU SessionShareCache', () => {
    const botanical = registry.getAsset('botanical')!;
    const width = botanical.info.width;
    const height = botanical.info.height;
    expect(width).toBe(SAMPLE_ASSET_WIDTH);
    expect(height).toBe(SAMPLE_ASSET_HEIGHT);

    const config: ShareConfig = {
      mode: 'zero-leakage-crypto',
      shareCount: 3,
      alphaL: 1,
      alphaC: 0,
      epsilon: 0.06,
      tileGrid: { cols: 8, rows: 8 },
      safeMode: false,
      redFlashGuard: true,
    };

    const prepared = prepareProtectedAsset(
      botanical.rgba,
      width,
      height,
      config,
      {
        streamSeed: 0x00c0_ffee,
        forensicTag: 'PF-ZLC30001',
        epoch: 2,
      },
      { linearRgb: botanical.linearRgb },
    );

    expect(prepared.shareCount).toBe(3);
    expect(prepared.scrambledShares).toHaveLength(3);
    expect(prepared.watermarkRgba.byteLength).toBe(0);
    expect(prepared.serverSplitMs).toBeGreaterThanOrEqual(0);

    const unscrambled = prepared.scrambledShares.map((s) =>
      unscrambleRgbaTiles(s, width, height, 8, 8, prepared.tileLutRgba),
    );
    const reconstructed = reconstructLinearAverage(unscrambled, width, height);
    expect(reconstructed.byteLength).toBe(botanical.rgba.byteLength);

    // Validate SessionShareCache LRU eviction and session eviction
    const cache = new SessionShareCache(2);
    cache.set('sess-a', 1, prepared);
    cache.set('sess-b', 1, prepared);
    expect(cache.size).toBe(2);
    // Touch sess-a so sess-b becomes LRU
    expect(cache.get('sess-a', 1)?.prepared).toBe(prepared);
    cache.set('sess-c', 1, prepared);
    expect(cache.size).toBe(2);
    expect(cache.get('sess-b', 1)).toBeUndefined();
    expect(cache.get('sess-a', 1)?.prepared).toBe(prepared);
    expect(cache.evictSession('sess-a')).toBe(1);
    expect(cache.get('sess-a', 1)).toBeUndefined();
  });
});

describe('SessionStore & BotGuard unit tests', () => {
  it('signs, verifies, rotates epochs, and rejects tampered or expired tokens', () => {
    const store = new SessionStore({ secret: 'unit-test-secret', ttlMs: 60_000 });
    const session = store.createSession({
      assetId: 'observatory',
      width: 512,
      height: 320,
      effectiveShareCount: 2,
      supportsCompression: true,
      client: { ip: '::ffff:127.0.0.1', userAgent: 'Vitest' },
      config: {
        mode: 'chromatic-metamer',
        shareCount: 2,
        alphaL: 0,
        alphaC: 0.85,
        epsilon: 0.06,
        tileGrid: { cols: 8, rows: 8 },
        safeMode: false,
        redFlashGuard: true,
      },
    });
    expect(session.supportsCompression).toBe(true);

    // Normalized IPv4 matches ::ffff:127.0.0.1
    const ok = store.verifyToken(session.token, { ip: '127.0.0.1' });
    expect(ok.valid).toBe(true);
    expect(ok.session?.sessionId).toBe(session.sessionId);

    // Tampered token fails HMAC check
    const tampered = `${session.token.slice(0, -1)}${session.token.endsWith('A') ? 'B' : 'A'}`;
    expect(store.verifyToken(tampered, { ip: '127.0.0.1' }).valid).toBe(false);

    // Different IP fails binding check
    expect(store.verifyToken(session.token, { ip: '10.0.0.99' }).valid).toBe(false);

    // Epoch rotation updates epoch and streamSeed
    const prevSeed = session.streamSeed;
    const rotated = store.rotateEpoch(session.sessionId);
    expect(rotated?.epoch).toBe(2);
    expect(rotated?.streamSeed).not.toBe(prevSeed);

    // Severe tamper immediately revokes session
    const tamperRes = store.recordTamper(session.sessionId, {
      type: 'readPixels',
      timestamp: Date.now(),
    });
    expect(tamperRes.revoked).toBe(true);
    expect(store.verifyToken(session.token, { ip: '127.0.0.1' }).valid).toBe(false);
  });

  it('scores automation signals, enforces token-bucket rate limits, and flags honeypot IPs', () => {
    const guard = new BotGuard({ bucketCapacity: 2, refillPerSecond: 1 });
    const now = 1_000_000;

    expect(guard.consumeRateLimit('192.168.1.5', now)).toBe(true);
    expect(guard.consumeRateLimit('192.168.1.5', now)).toBe(true);
    expect(guard.consumeRateLimit('192.168.1.5', now)).toBe(false);
    expect(guard.consumeRateLimit('192.168.1.5', now + 1500)).toBe(true);

    const risk = guard.evaluateRisk({
      ip: '192.168.1.5',
      userAgent: 'Mozilla/5.0 HeadlessChrome/125.0',
      clientSignals: { webdriver: true, renderer: 'Google SwiftShader' },
    });
    expect(risk.suspicious).toBe(true);
    expect(risk.blocked).toBe(false);
    expect(risk.score).toBe(100);
    expect(risk.reasons.length).toBeGreaterThanOrEqual(3);

    guard.flagHoneypot('192.168.1.5', 'bait-token');
    expect(guard.isBlocked('192.168.1.5')).toBe(true);
    expect(guard.evaluateRisk({ ip: '192.168.1.5' }).blocked).toBe(true);
  });
});
