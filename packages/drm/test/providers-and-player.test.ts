import { bytesToBase64Url } from '@phantomframe/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildClearKeyLicensePayload,
  ClearKeyAdapter,
  FairPlayAdapter,
  MseEmePlayer,
  parseClearKeyChallenge,
  parseClearKeyLicensePayload,
  PlayReadyAdapter,
  WidevineAdapter,
  type MseEmeError,
} from '../src/index.js';

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe('W3C ClearKey JWK helpers', () => {
  it('round-trips buildClearKeyLicensePayload and parseClearKeyLicensePayload per W3C ClearKey spec', () => {
    const kid = hexToBytes('11223344556677889900aabbccddeeff');
    const key = hexToBytes('fedcba98765432100123456789abcdef');

    const payloadBytes = buildClearKeyLicensePayload([{ kid, key }]);
    const json = JSON.parse(new TextDecoder().decode(payloadBytes)) as {
      keys: Array<{ kty: string; k: string; kid: string }>;
      type: string;
    };

    expect(json.type).toBe('temporary');
    expect(json.keys).toHaveLength(1);
    expect(json.keys[0]).toEqual({
      kty: 'oct',
      k: bytesToBase64Url(key),
      kid: bytesToBase64Url(kid),
    });
    // Ensure unpadded base64url (no '=', '+', or '/')
    expect(json.keys[0].k).not.toMatch(/[=+/]/);
    expect(json.keys[0].kid).not.toMatch(/[=+/]/);

    const parsed = parseClearKeyLicensePayload(payloadBytes);
    expect(parsed).toHaveLength(1);
    expect(Array.from(parsed[0].kid)).toEqual(Array.from(kid));
    expect(Array.from(parsed[0].key)).toEqual(Array.from(key));
  });

  it('parses W3C ClearKey license challenge JSON and rejects malformed challenges', () => {
    const kid = hexToBytes('00112233445566778899aabbccddeeff');
    const kidB64 = bytesToBase64Url(kid);
    const challengeBytes = new TextEncoder().encode(
      JSON.stringify({ kids: [kidB64], type: 'temporary' }),
    );

    const parsed = parseClearKeyChallenge(challengeBytes.buffer);
    expect(parsed).toEqual({ kids: [kidB64], type: 'temporary' });

    const badBuf = new TextEncoder().encode('not-json').buffer;
    expect(() => parseClearKeyChallenge(badBuf)).toThrow(/Invalid ClearKey challenge/);

    const missingKids = new TextEncoder().encode(JSON.stringify({ type: 'temporary' })).buffer;
    expect(() => parseClearKeyChallenge(missingKids)).toThrow(/kids/);
  });
});

describe('DRM Provider Adapters', () => {
  it('ClearKeyAdapter posts { kids } challenge with Bearer token and returns JWK license buffer', async () => {
    const kid = hexToBytes('11223344556677889900aabbccddeeff');
    const key = hexToBytes('0123456789abcdef0123456789abcdef');
    const licensePayload = buildClearKeyLicensePayload([{ kid, key }]);

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer tok-123');
      expect(headers['Content-Type']).toBe('application/json');
      expect(headers['X-PhantomFrame-Asset']).toBe('asset-42');
      const sent = JSON.parse(String(init?.body)) as { kids: string[]; assetId: string };
      expect(sent.kids).toEqual([bytesToBase64Url(kid)]);
      expect(sent.assetId).toBe('asset-42');

      return new Response(licensePayload, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const adapter = new ClearKeyAdapter({
      licenseUrl: 'https://example.test/api/drm/clearkey/license',
      fetchImpl: fetchMock as unknown as typeof fetch,
      navigator: {
        requestMediaKeySystemAccess: async () =>
          ({
            keySystem: 'org.w3.clearkey',
            createMediaKeys: async () => ({ id: 'mk' }) as unknown as MediaKeys,
          }) as unknown as MediaKeySystemAccess,
      },
    });

    const probe = await adapter.probe();
    expect(probe.tier).toBe('CLEARKEY_DEMO');
    expect(probe.hardwareBlackoutGuaranteed).toBe(false);

    const challenge = new TextEncoder().encode(
      JSON.stringify({ kids: [bytesToBase64Url(kid)], type: 'temporary' }),
    );
    const resp = await adapter.requestLicense(challenge.buffer, {
      sessionToken: 'tok-123',
      assetId: 'asset-42',
    });
    const decoded = parseClearKeyLicensePayload(resp);
    expect(Array.from(decoded[0].key)).toEqual(Array.from(key));
  });

  it('WidevineAdapter distinguishes L1 hardware vs L3 software honestly', async () => {
    const okNav = {
      requestMediaKeySystemAccess: async () =>
        ({
          keySystem: 'com.widevine.alpha',
          createMediaKeys: async () => ({}) as MediaKeys,
        }) as unknown as MediaKeySystemAccess,
    };

    const l1 = new WidevineAdapter({
      licenseUrl: 'https://license.example/wv',
      robustness: 'HW_SECURE_ALL',
      navigator: okNav,
    });
    const l1Report = await l1.probe();
    expect(l1Report.tier).toBe('HARDWARE_DRM');
    expect(l1Report.hardwareBlackoutGuaranteed).toBe(true);

    const l3 = new WidevineAdapter({
      licenseUrl: 'https://license.example/wv',
      robustness: 'SW_SECURE_CRYPTO',
      navigator: okNav,
    });
    const l3Report = await l3.probe();
    expect(l3Report.tier).toBe('SOFTWARE_DRM');
    expect(l3Report.hardwareBlackoutGuaranteed).toBe(false);
  });

  it('PlayReadyAdapter reports SL3000 hardware blackout and POSTs license challenges', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([9, 8, 7]), { status: 200 }));
    const pr = new PlayReadyAdapter({
      licenseUrl: 'https://license.example/pr',
      fetchImpl: fetchMock as unknown as typeof fetch,
      navigator: {
        requestMediaKeySystemAccess: async () =>
          ({
            keySystem: 'com.microsoft.playready.recommendation.3000',
            createMediaKeys: async () => ({}) as MediaKeys,
          }) as unknown as MediaKeySystemAccess,
      },
    });

    const report = await pr.probe();
    expect(report.tier).toBe('HARDWARE_DRM');
    expect(report.keySystem).toBe('com.microsoft.playready.recommendation.3000');
    expect(report.hardwareBlackoutGuaranteed).toBe(true);

    const res = await pr.requestLicense(new Uint8Array([1, 2, 3]).buffer, {
      sessionToken: 's1',
      assetId: 'a1',
    });
    expect(Array.from(new Uint8Array(res))).toEqual([9, 8, 7]);
  });

  it('FairPlayAdapter fetches and caches DER server certificate and sets it on MediaKeys', async () => {
    const certBytes = new Uint8Array([0x30, 0x82, 0x01, 0x0a]);
    const ckcBytes = new Uint8Array([0xaa, 0xbb, 0xcc]);

    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('cert')) {
        return new Response(certBytes, { status: 200 });
      }
      return new Response(ckcBytes, { status: 200 });
    });

    const setServerCertificate = vi.fn(async () => true);
    const setMediaKeys = vi.fn(async () => undefined);

    const fps = new FairPlayAdapter({
      licenseUrl: 'https://license.example/fps/license',
      certificateUrl: 'https://license.example/fps/cert.der',
      fetchImpl: fetchMock as unknown as typeof fetch,
      navigator: {
        requestMediaKeySystemAccess: async () =>
          ({
            keySystem: 'com.apple.fps.1_0',
            createMediaKeys: async () =>
              ({ setServerCertificate }) as unknown as MediaKeys,
          }) as unknown as MediaKeySystemAccess,
      },
    });

    await fps.createMediaKeys({ setMediaKeys } as unknown as HTMLVideoElement);
    expect(setServerCertificate).toHaveBeenCalledTimes(1);
    expect(setMediaKeys).toHaveBeenCalledTimes(1);

    // Second call uses cached cert
    const cachedCert = await fps.loadServerCertificate();
    expect(Array.from(cachedCert)).toEqual(Array.from(certBytes));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const ckc = await fps.requestLicense(new Uint8Array([1, 2]).buffer, {
      sessionToken: 's-fps',
      assetId: 'asset-fps',
    });
    expect(Array.from(new Uint8Array(ckc))).toEqual(Array.from(ckcBytes));
  });
});

describe('MseEmePlayer', () => {
  const originalMediaSource = (globalThis as Record<string, unknown>).MediaSource;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  afterEach(() => {
    if (originalMediaSource === undefined) {
      delete (globalThis as Record<string, unknown>).MediaSource;
    } else {
      (globalThis as Record<string, unknown>).MediaSource = originalMediaSource;
    }
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it('hardens attached <video> element and gracefully reports MSE_UNSUPPORTED when MSE is absent', async () => {
    delete (globalThis as Record<string, unknown>).MediaSource;

    const attrs = new Map<string, string>();
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const mockVideo = {
      muted: false,
      playsInline: false,
      loop: false,
      autoplay: false,
      controls: true,
      disablePictureInPicture: false,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      addEventListener: (t: string, fn: (ev: Event) => void) => {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t)!.add(fn);
      },
      removeEventListener: (t: string, fn: (ev: Event) => void) => {
        listeners.get(t)?.delete(fn);
      },
      pause: vi.fn(),
      load: vi.fn(),
    } as unknown as HTMLVideoElement;

    const errors: MseEmeError[] = [];
    const adapter = new ClearKeyAdapter({
      licenseUrl: 'https://example.test/license',
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });

    const player = new MseEmePlayer({
      adapter,
      licenseContext: { sessionToken: 't', assetId: 'a' },
      onError: (e) => errors.push(e),
    });

    player.attach(mockVideo);
    expect(mockVideo.muted).toBe(true);
    expect(mockVideo.playsInline).toBe(true);
    expect(mockVideo.loop).toBe(true);
    expect(attrs.get('controlsList')).toBe(
      'nodownload noplaybackrate noremoteplayback',
    );
    expect(attrs.has('disablePictureInPicture')).toBe(true);

    const ok = await player.load(new Uint8Array([0, 1, 2]));
    expect(ok).toBe(false);
    expect(player.state).toBe('error');
    expect(errors[0]?.code).toBe('MSE_UNSUPPORTED');

    player.destroy();
    expect(player.state).toBe('destroyed');
  });

  it('executes full MSE SourceBuffer + EME encrypted->generateRequest->message->update lifecycle', async () => {
    const appendedChunks: Uint8Array[] = [];
    const sessionUpdates: ArrayBuffer[] = [];
    const sessionListeners = new Map<string, Array<(ev: Event) => void>>();
    const videoListeners = new Map<string, Array<(ev: Event) => void>>();

    const mockSession = {
      addEventListener: (t: string, fn: (ev: Event) => void) => {
        sessionListeners.set(t, [...(sessionListeners.get(t) ?? []), fn]);
      },
      generateRequest: vi.fn(async () => {
        const challenge = new TextEncoder().encode(
          JSON.stringify({ kids: ['ESIzRFVmd4iZAKq7zN3u_w'] }),
        );
        for (const fn of sessionListeners.get('message') ?? []) {
          fn({ message: challenge.buffer } as unknown as Event);
        }
      }),
      update: vi.fn(async (buf: ArrayBuffer) => {
        sessionUpdates.push(buf);
      }),
      close: vi.fn(async () => undefined),
    } as unknown as MediaKeySession;

    const mockMediaKeys = {
      createSession: vi.fn(() => mockSession),
    } as unknown as MediaKeys;

    class MockSourceBuffer {
      private l = new Map<string, Array<(ev: Event) => void>>();
      addEventListener(t: string, fn: (ev: Event) => void) {
        this.l.set(t, [...(this.l.get(t) ?? []), fn]);
      }
      removeEventListener(t: string, fn: (ev: Event) => void) {
        this.l.set(
          t,
          (this.l.get(t) ?? []).filter((f) => f !== fn),
        );
      }
      appendBuffer(data: BufferSource) {
        appendedChunks.push(
          data instanceof Uint8Array
            ? new Uint8Array(data)
            : new Uint8Array(data as ArrayBuffer),
        );
        queueMicrotask(() => {
          for (const fn of this.l.get('updateend') ?? []) {
            fn({ type: 'updateend' } as Event);
          }
        });
      }
    }

    class MockMediaSource {
      readyState = 'open';
      private l = new Map<string, Array<(ev: Event) => void>>();
      static isTypeSupported = () => true;
      addEventListener(t: string, fn: (ev: Event) => void) {
        this.l.set(t, [...(this.l.get(t) ?? []), fn]);
        if (t === 'sourceopen') {
          queueMicrotask(() => fn({ type: 'sourceopen' } as Event));
        }
      }
      removeEventListener(t: string, fn: (ev: Event) => void) {
        this.l.set(
          t,
          (this.l.get(t) ?? []).filter((f) => f !== fn),
        );
      }
      addSourceBuffer() {
        return new MockSourceBuffer();
      }
      endOfStream() {
        this.readyState = 'ended';
      }
    }

    (globalThis as Record<string, unknown>).MediaSource = MockMediaSource;
    URL.createObjectURL = vi.fn(() => 'blob:mock-drm-loop');
    URL.revokeObjectURL = vi.fn();

    const mockVideo = {
      muted: false,
      playsInline: false,
      loop: false,
      autoplay: false,
      controls: false,
      src: '',
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      addEventListener: (t: string, fn: (ev: Event) => void) => {
        videoListeners.set(t, [...(videoListeners.get(t) ?? []), fn]);
      },
      removeEventListener: (t: string, fn: (ev: Event) => void) => {
        videoListeners.set(
          t,
          (videoListeners.get(t) ?? []).filter((f) => f !== fn),
        );
      },
      setMediaKeys: vi.fn(async () => undefined),
      play: vi.fn(async () => undefined),
      pause: vi.fn(),
      load: vi.fn(),
    } as unknown as HTMLVideoElement;

    const licenseResp = new Uint8Array([10, 20, 30]).buffer;
    const mockAdapter = {
      name: 'MockClearKey',
      keySystem: 'org.w3.clearkey',
      probe: vi.fn(),
      createMediaKeys: vi.fn(async () => mockMediaKeys),
      requestLicense: vi.fn(async () => licenseResp),
    };

    const acquired: Array<{ keySystem: string; initDataType: string }> = [];
    const player = new MseEmePlayer({
      adapter: mockAdapter,
      licenseContext: { sessionToken: 'tok', assetId: 'img-1' },
      onLicenseAcquired: (ev) => acquired.push(ev),
    });

    player.attach(mockVideo);
    const loaded = await player.load({
      initSegment: new Uint8Array([1, 2, 3]),
      mediaSegment: new Uint8Array([4, 5, 6]),
    });

    expect(loaded).toBe(true);
    expect(appendedChunks).toHaveLength(2);
    expect(Array.from(appendedChunks[0])).toEqual([1, 2, 3]);
    expect(Array.from(appendedChunks[1])).toEqual([4, 5, 6]);

    // Simulate browser firing EME 'encrypted' event with PSSH initData
    const psshInitData = new Uint8Array([0x00, 0x00, 0x00, 0x20]).buffer;
    for (const fn of videoListeners.get('encrypted') ?? []) {
      fn({ initDataType: 'cenc', initData: psshInitData } as unknown as Event);
    }

    // Wait for async license exchange microtasks
    await new Promise((r) => setTimeout(r, 10));

    expect(mockAdapter.requestLicense).toHaveBeenCalledTimes(1);
    expect(sessionUpdates).toHaveLength(1);
    expect(acquired).toEqual([
      { keySystem: 'org.w3.clearkey', initDataType: 'cenc' },
    ]);
    expect(player.state).toBe('playing');

    player.destroy();
    expect(mockSession.close).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-drm-loop');
  });
});
