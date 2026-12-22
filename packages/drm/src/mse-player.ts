import type {
  DrmLicenseContext,
  DrmProviderAdapter,
} from '@phantomframe/shared';
import { DEFAULT_VIDEO_CONTENT_TYPE } from './capability-probe.js';

export type MseEmePlayerState =
  | 'idle'
  | 'initializing'
  | 'license-pending'
  | 'playing'
  | 'error'
  | 'destroyed';

export type MseEmeErrorCode =
  | 'NO_VIDEO_ELEMENT'
  | 'MSE_UNSUPPORTED'
  | 'CODEC_UNSUPPORTED'
  | 'MEDIA_KEYS_FAILED'
  | 'LICENSE_FAILED'
  | 'SOURCE_BUFFER_FAILED'
  | 'FETCH_FAILED'
  | 'PLAYBACK_FAILED';

export interface MseEmeError {
  code: MseEmeErrorCode;
  message: string;
  cause?: unknown;
  recoverable: boolean;
}

export interface MseEmeLicenseEvent {
  keySystem: string;
  initDataType: string;
}

export interface MseEmePlayerOptions {
  adapter: DrmProviderAdapter;
  licenseContext: DrmLicenseContext;
  mimeType?: string;
  onStateChange?: (state: MseEmePlayerState) => void;
  onError?: (error: MseEmeError) => void;
  onLicenseAcquired?: (event: MseEmeLicenseEvent) => void;
}

export interface MseEmeSegmentInput {
  initSegment: Uint8Array;
  mediaSegment?: Uint8Array;
  mimeType?: string;
}

function arrayBufferFingerprint(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function appendBufferAsync(
  sourceBuffer: SourceBuffer,
  data: Uint8Array,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onUpdateEnd = () => {
      cleanup();
      resolve();
    };
    const onError = (ev: Event) => {
      cleanup();
      reject(new Error(`SourceBuffer append error: ${ev.type}`));
    };
    const cleanup = () => {
      sourceBuffer.removeEventListener('updateend', onUpdateEnd);
      sourceBuffer.removeEventListener('error', onError);
    };

    sourceBuffer.addEventListener('updateend', onUpdateEnd, { once: true });
    sourceBuffer.addEventListener('error', onError, { once: true });
    try {
      sourceBuffer.appendBuffer(data as BufferSource);
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}

/**
 * Browser controller wiring a hardened `<video>` element to Media Source Extensions (MSE)
 * and Encrypted Media Extensions (EME) via any pluggable `DrmProviderAdapter`.
 *
 * Gracefully catches codec, MediaKeys, license, or SourceBuffer rejections and reports
 * structured `MseEmeError` events so the viewer can fall back cleanly to WebGL2 temporal mode.
 */
export class MseEmePlayer {
  private readonly adapter: DrmProviderAdapter;
  private readonly licenseContext: DrmLicenseContext;
  private readonly defaultMimeType: string;
  private readonly onStateChange?: (state: MseEmePlayerState) => void;
  private readonly onError?: (error: MseEmeError) => void;
  private readonly onLicenseAcquired?: (event: MseEmeLicenseEvent) => void;

  private video: HTMLVideoElement | null = null;
  private mediaKeys: MediaKeys | null = null;
  private mediaSource: MediaSource | null = null;
  private objectUrl: string | null = null;
  private activeSessions: MediaKeySession[] = [];
  private seenInitData = new Set<string>();
  private currentState: MseEmePlayerState = 'idle';
  private currentError: MseEmeError | null = null;

  private boundEncryptedHandler: ((ev: Event) => void) | null = null;
  private boundContextMenuHandler: ((ev: Event) => void) | null = null;

  constructor(options: MseEmePlayerOptions) {
    this.adapter = options.adapter;
    this.licenseContext = options.licenseContext;
    this.defaultMimeType = options.mimeType ?? DEFAULT_VIDEO_CONTENT_TYPE;
    this.onStateChange = options.onStateChange;
    this.onError = options.onError;
    this.onLicenseAcquired = options.onLicenseAcquired;
  }

  get state(): MseEmePlayerState {
    return this.currentState;
  }

  get lastError(): MseEmeError | null {
    return this.currentError;
  }

  get videoElement(): HTMLVideoElement | null {
    return this.video;
  }

  private isTerminalState(): boolean {
    return this.currentState === 'error' || this.currentState === 'destroyed';
  }

  private setState(next: MseEmePlayerState): void {
    if (this.currentState === next) return;
    this.currentState = next;
    this.onStateChange?.(next);
  }

  private reportError(
    code: MseEmeErrorCode,
    message: string,
    cause?: unknown,
    recoverable = true,
  ): false {
    const err: MseEmeError = { code, message, cause, recoverable };
    this.currentError = err;
    this.setState('error');
    this.onError?.(err);
    return false;
  }

  /**
   * Attaches and hardens a `<video>` element for loop DRM playback:
   * `muted`, `playsInline`, `loop`, `disablePictureInPicture`, and restricted `controlsList`.
   */
  attach(video: HTMLVideoElement): void {
    if (this.currentState === 'destroyed') {
      throw new Error('Cannot attach a destroyed MseEmePlayer');
    }
    this.detachListeners();
    this.video = video;

    video.muted = true;
    video.playsInline = true;
    video.loop = true;
    video.autoplay = true;
    video.controls = false;

    if (typeof video.setAttribute === 'function') {
      video.setAttribute('muted', '');
      video.setAttribute('playsinline', '');
      video.setAttribute('loop', '');
      video.setAttribute(
        'controlsList',
        'nodownload noplaybackrate noremoteplayback',
      );
      video.setAttribute('disablePictureInPicture', '');
    }

    const videoWithPip = video as HTMLVideoElement & {
      disablePictureInPicture?: boolean;
    };
    try {
      videoWithPip.disablePictureInPicture = true;
    } catch {
      // Some environments expose disablePictureInPicture as read-only
    }

    this.boundContextMenuHandler = (ev: Event) => {
      ev.preventDefault();
    };
    if (typeof video.addEventListener === 'function') {
      video.addEventListener('contextmenu', this.boundContextMenuHandler);
    }
  }

  /**
   * Fetches an encrypted fMP4 loop from a URL (attaching Bearer session auth)
   * and feeds it into the MSE + EME playback pipeline.
   */
  async loadFromUrl(
    url: string,
    mimeType?: string,
    fetchImpl?: typeof fetch,
  ): Promise<boolean> {
    const fetcher = fetchImpl ?? globalThis.fetch.bind(globalThis);
    try {
      const res = await fetcher(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.licenseContext.sessionToken}`,
          'X-PhantomFrame-Asset': this.licenseContext.assetId,
        },
      });
      if (!res.ok) {
        return this.reportError(
          'FETCH_FAILED',
          `Failed to fetch encrypted DRM loop (${res.status} ${res.statusText})`,
        );
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      return await this.load({ initSegment: bytes, mimeType });
    } catch (err) {
      return this.reportError(
        'FETCH_FAILED',
        `Network error fetching DRM loop: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  /**
   * Initializes EME MediaKeys + MSE SourceBuffer and appends init + media segments.
   * Returns `true` if the pipeline initialized cleanly, or `false` after reporting a
   * structured `MseEmeError` (never throws unhandled rejections).
   */
  async load(input: MseEmeSegmentInput | Uint8Array): Promise<boolean> {
    if (!this.video) {
      return this.reportError(
        'NO_VIDEO_ELEMENT',
        'Call attach(video) before calling load()',
      );
    }

    const segments: MseEmeSegmentInput =
      input instanceof Uint8Array ? { initSegment: input } : input;
    const mimeType = segments.mimeType ?? this.defaultMimeType;

    if (typeof MediaSource === 'undefined') {
      return this.reportError(
        'MSE_UNSUPPORTED',
        'MediaSource Extensions (MSE) are not available in this environment',
      );
    }

    if (
      typeof MediaSource.isTypeSupported === 'function' &&
      !MediaSource.isTypeSupported(mimeType)
    ) {
      return this.reportError(
        'CODEC_UNSUPPORTED',
        `Browser MediaSource rejected codec/container "${mimeType}"`,
      );
    }

    this.setState('initializing');
    this.seenInitData.clear();

    try {
      this.mediaKeys = await this.adapter.createMediaKeys(this.video);
    } catch (err) {
      return this.reportError(
        'MEDIA_KEYS_FAILED',
        `Failed to initialize EME MediaKeys (${this.adapter.keySystem}): ${
          err instanceof Error ? err.message : String(err)
        }`,
        err,
      );
    }

    // Bind EME encrypted event -> MediaKeySession.generateRequest -> message -> requestLicense -> update
    this.boundEncryptedHandler = (rawEvent: Event) => {
      void this.handleEncryptedEvent(rawEvent as MediaEncryptedEvent);
    };
    this.video.addEventListener('encrypted', this.boundEncryptedHandler);

    // Wire MediaSource + SourceBuffer
    try {
      this.revokeObjectUrl();
      const mediaSource = new MediaSource();
      this.mediaSource = mediaSource;

      const sourceOpenPromise = new Promise<void>((resolve, reject) => {
        const onOpen = () => {
          mediaSource.removeEventListener('sourceopen', onOpen);
          resolve();
        };
        const onClose = () => {
          mediaSource.removeEventListener('sourceopen', onOpen);
          reject(new Error('MediaSource closed before sourceopen fired'));
        };
        mediaSource.addEventListener('sourceopen', onOpen, { once: true });
        mediaSource.addEventListener('sourceclose', onClose, { once: true });
      });

      this.objectUrl = URL.createObjectURL(mediaSource);
      this.video.src = this.objectUrl;

      await sourceOpenPromise;
      if (this.currentState === 'destroyed') {
        return false;
      }

      const sourceBuffer = mediaSource.addSourceBuffer(mimeType);
      await appendBufferAsync(sourceBuffer, segments.initSegment);
      if (segments.mediaSegment && segments.mediaSegment.byteLength > 0) {
        await appendBufferAsync(sourceBuffer, segments.mediaSegment);
      }

      if (mediaSource.readyState === 'open') {
        mediaSource.endOfStream();
      }
    } catch (err) {
      return this.reportError(
        'SOURCE_BUFFER_FAILED',
        `MSE SourceBuffer pipeline failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
        err,
      );
    }

    try {
      if (typeof this.video.play === 'function') {
        await this.video.play();
      }
      if (!this.isTerminalState()) {
        this.setState('playing');
      }
      return true;
    } catch (err) {
      return this.reportError(
        'PLAYBACK_FAILED',
        `Video playback could not start (autoplay or decode policy): ${
          err instanceof Error ? err.message : String(err)
        }`,
        err,
        true,
      );
    }
  }

  private async handleEncryptedEvent(
    event: MediaEncryptedEvent,
  ): Promise<void> {
    if (!this.mediaKeys || this.currentState === 'destroyed') {
      return;
    }
    if (!event.initData) {
      return;
    }

    const fingerprint = `${event.initDataType}:${arrayBufferFingerprint(event.initData)}`;
    if (this.seenInitData.has(fingerprint)) {
      return;
    }
    this.seenInitData.add(fingerprint);

    this.setState('license-pending');

    try {
      const session = this.mediaKeys.createSession('temporary');
      this.activeSessions.push(session);

      session.addEventListener('message', (rawMsg: Event) => {
        const msgEvent = rawMsg as MediaKeyMessageEvent;
        void (async () => {
          try {
            const license = await this.adapter.requestLicense(
              msgEvent.message,
              this.licenseContext,
            );
            await session.update(license);
            this.onLicenseAcquired?.({
              keySystem: this.adapter.keySystem,
              initDataType: event.initDataType,
            });
            if (!this.isTerminalState()) {
              this.setState('playing');
            }
          } catch (err) {
            this.reportError(
              'LICENSE_FAILED',
              `DRM license exchange failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
              err,
            );
          }
        })();
      });

      await session.generateRequest(event.initDataType, event.initData);
    } catch (err) {
      this.reportError(
        'LICENSE_FAILED',
        `EME MediaKeySession.generateRequest failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
        err,
      );
    }
  }

  private detachListeners(): void {
    if (this.video) {
      if (this.boundEncryptedHandler) {
        this.video.removeEventListener('encrypted', this.boundEncryptedHandler);
      }
      if (this.boundContextMenuHandler) {
        this.video.removeEventListener(
          'contextmenu',
          this.boundContextMenuHandler,
        );
      }
    }
    this.boundEncryptedHandler = null;
    this.boundContextMenuHandler = null;
  }

  private revokeObjectUrl(): void {
    if (this.objectUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
      URL.revokeObjectURL(this.objectUrl);
    }
    this.objectUrl = null;
  }

  /**
   * Tears down EME sessions, detaches event listeners, revokes Object URLs,
   * and clears the `<video>` element source.
   */
  destroy(): void {
    this.detachListeners();
    for (const session of this.activeSessions) {
      try {
        void session.close();
      } catch {
        // Ignore session teardown errors
      }
    }
    this.activeSessions = [];
    this.seenInitData.clear();
    this.revokeObjectUrl();

    if (this.video) {
      try {
        this.video.pause?.();
        this.video.removeAttribute?.('src');
        this.video.load?.();
      } catch {
        // Ignore DOM teardown errors in headless/mock environments
      }
    }

    this.mediaSource = null;
    this.mediaKeys = null;
    this.video = null;
    this.setState('destroyed');
  }
}
