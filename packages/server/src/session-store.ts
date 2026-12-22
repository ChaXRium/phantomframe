import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type ShareConfig,
  type TamperEvent,
  type TamperEventType,
  bytesToBase64Url,
} from '@phantomframe/shared';

export interface SessionStoreOptions {
  secret?: string;
  ttlMs?: number;
  tamperThreshold?: number;
  strictIpBinding?: boolean;
  strictUserAgentBinding?: boolean;
}

export interface SessionClientContext {
  ip?: string;
  userAgent?: string;
}

export interface CreateSessionInput {
  assetId: string;
  width: number;
  height: number;
  config: ShareConfig;
  effectiveShareCount: number;
  supportsCompression?: boolean;
  client?: SessionClientContext;
  riskScore?: number;
}

export interface SessionRecord {
  sessionId: string;
  token: string;
  assetId: string;
  width: number;
  height: number;
  config: ShareConfig;
  effectiveShareCount: number;
  supportsCompression: boolean;
  ipHash: string;
  fingerprintHash: string;
  streamSeed: number;
  forensicTag: string;
  drmKid: Uint8Array;
  drmKey: Uint8Array;
  epoch: number;
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
  revokeReason?: string;
  riskScore: number;
  tamperEvents: TamperEvent[];
}

export interface VerifyTokenResult {
  valid: boolean;
  session?: SessionRecord;
  reason?: string;
}

export interface RecordTamperResult {
  found: boolean;
  revoked: boolean;
  tamperCount: number;
  reason?: string;
}

export type SessionRevokeListener = (session: SessionRecord, reason: string) => void;

const SEVERE_TAMPER_TYPES = new Set<TamperEventType>([
  'readPixels',
  'captureStream',
  'headlessDetected',
]);

export function normalizeIp(rawIp: string | undefined): string {
  if (!rawIp) return '127.0.0.1';
  const trimmed = rawIp.trim();
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function randomUint32(): number {
  return randomBytes(4).readUInt32BE(0) >>> 0;
}

export class SessionStore {
  private readonly secret: Buffer;
  private readonly ttlMs: number;
  private readonly tamperThreshold: number;
  private readonly strictIpBinding: boolean;
  private readonly strictUserAgentBinding: boolean;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly revokeListeners = new Set<SessionRevokeListener>();

  constructor(opts?: SessionStoreOptions) {
    this.secret = opts?.secret
      ? Buffer.from(opts.secret, 'utf8')
      : randomBytes(32);
    this.ttlMs = Math.max(1_000, opts?.ttlMs ?? 120_000);
    this.tamperThreshold = Math.max(1, opts?.tamperThreshold ?? 3);
    this.strictIpBinding = opts?.strictIpBinding ?? true;
    this.strictUserAgentBinding = opts?.strictUserAgentBinding ?? false;
  }

  onRevoke(listener: SessionRevokeListener): () => void {
    this.revokeListeners.add(listener);
    return () => {
      this.revokeListeners.delete(listener);
    };
  }

  private signPayload(payloadB64: string): string {
    const mac = createHmac('sha256', this.secret).update(payloadB64, 'utf8').digest();
    return bytesToBase64Url(new Uint8Array(mac.buffer, mac.byteOffset, mac.byteLength));
  }

  private issueToken(sessionId: string, assetId: string, expiresAt: number): string {
    const payloadJson = JSON.stringify({ sid: sessionId, aid: assetId, exp: expiresAt });
    const payloadB64 = bytesToBase64Url(new TextEncoder().encode(payloadJson));
    const sig = this.signPayload(payloadB64);
    return `${payloadB64}.${sig}`;
  }

  createSession(input: CreateSessionInput): SessionRecord {
    const now = Date.now();
    const sessionId = randomBytes(12).toString('hex');
    const expiresAt = now + this.ttlMs;
    const normIp = normalizeIp(input.client?.ip);
    const normUa = (input.client?.userAgent ?? '').trim();

    const ipHash = sha256Hex(normIp);
    const fingerprintHash = sha256Hex(`${normIp}|${normUa}`);
    const streamSeed = randomUint32() || 0x5046_0001;
    const forensicTag = `PF-${sessionId.slice(0, 8).toUpperCase()}`;
    const drmKid = new Uint8Array(randomBytes(16));
    const drmKey = new Uint8Array(randomBytes(16));
    const token = this.issueToken(sessionId, input.assetId, expiresAt);

    const record: SessionRecord = {
      sessionId,
      token,
      assetId: input.assetId,
      width: input.width,
      height: input.height,
      config: {
        ...input.config,
        tileGrid: { ...input.config.tileGrid },
      },
      effectiveShareCount: input.effectiveShareCount,
      supportsCompression: Boolean(input.supportsCompression),
      ipHash,
      fingerprintHash,
      streamSeed,
      forensicTag,
      drmKid,
      drmKey,
      epoch: 1,
      createdAt: now,
      expiresAt,
      revoked: false,
      riskScore: input.riskScore ?? 0,
      tamperEvents: [],
    };

    this.sessions.set(sessionId, record);
    return record;
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  verifyToken(token: string | undefined, client?: SessionClientContext): VerifyTokenResult {
    if (!token || typeof token !== 'string') {
      return { valid: false, reason: 'Missing session token' };
    }

    const dotIdx = token.indexOf('.');
    if (dotIdx <= 0 || dotIdx === token.length - 1 || token.indexOf('.', dotIdx + 1) !== -1) {
      return { valid: false, reason: 'Malformed session token' };
    }

    const payloadB64 = token.slice(0, dotIdx);
    const providedSig = token.slice(dotIdx + 1);
    const expectedSig = this.signPayload(payloadB64);

    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) {
      return { valid: false, reason: 'Invalid session token signature' };
    }

    let parsed: { sid?: unknown; aid?: unknown; exp?: unknown };
    try {
      const jsonStr = Buffer.from(payloadB64, 'base64url').toString('utf8');
      parsed = JSON.parse(jsonStr) as { sid?: unknown; aid?: unknown; exp?: unknown };
    } catch {
      return { valid: false, reason: 'Corrupted session token payload' };
    }

    if (typeof parsed.sid !== 'string' || typeof parsed.aid !== 'string' || typeof parsed.exp !== 'number') {
      return { valid: false, reason: 'Incomplete session token claims' };
    }

    const now = Date.now();
    if (now > parsed.exp) {
      this.sessions.delete(parsed.sid);
      return { valid: false, reason: 'Session token expired' };
    }

    const session = this.sessions.get(parsed.sid);
    if (!session) {
      return { valid: false, reason: 'Session not found' };
    }

    if (session.revoked) {
      return {
        valid: false,
        session,
        reason: session.revokeReason ?? 'Session revoked',
      };
    }

    if (now > session.expiresAt) {
      this.sessions.delete(session.sessionId);
      return { valid: false, reason: 'Session expired' };
    }

    if (session.assetId !== parsed.aid) {
      return { valid: false, reason: 'Token asset mismatch' };
    }

    if (client?.ip && this.strictIpBinding) {
      const reqIpHash = sha256Hex(normalizeIp(client.ip));
      if (reqIpHash !== session.ipHash) {
        return { valid: false, reason: 'Session IP binding mismatch' };
      }
    }

    if (client && this.strictUserAgentBinding) {
      const reqFpHash = sha256Hex(`${normalizeIp(client.ip)}|${(client.userAgent ?? '').trim()}`);
      if (reqFpHash !== session.fingerprintHash) {
        return { valid: false, reason: 'Session client fingerprint mismatch' };
      }
    }

    return { valid: true, session };
  }

  rotateEpoch(sessionId: string): SessionRecord | undefined {
    const session = this.sessions.get(sessionId);
    if (!session || session.revoked) return undefined;
    session.epoch += 1;
    let nextSeed = randomUint32() || 0x5046_0002;
    if (nextSeed === session.streamSeed) {
      nextSeed = (nextSeed ^ 0xa5a5_5a5a) >>> 0;
    }
    session.streamSeed = nextSeed;
    return session;
  }

  recordTamper(sessionId: string, event: TamperEvent): RecordTamperResult {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { found: false, revoked: false, tamperCount: 0, reason: 'Session not found' };
    }

    session.tamperEvents.push({
      type: event.type,
      timestamp: typeof event.timestamp === 'number' ? event.timestamp : Date.now(),
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
    });

    const tamperCount = session.tamperEvents.length;
    const isSevere = SEVERE_TAMPER_TYPES.has(event.type);

    if (!session.revoked && (isSevere || tamperCount >= this.tamperThreshold)) {
      const reason = isSevere
        ? `Severe tamper event detected: ${event.type}`
        : `Tamper event threshold reached (${tamperCount}/${this.tamperThreshold})`;
      this.revokeSession(sessionId, reason);
    }

    return {
      found: true,
      revoked: session.revoked,
      tamperCount,
      ...(session.revokeReason !== undefined ? { reason: session.revokeReason } : {}),
    };
  }

  revokeSession(sessionId: string, reason = 'Session revoked'): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.revoked) return true;
    session.revoked = true;
    session.revokeReason = reason;
    for (const listener of this.revokeListeners) {
      try {
        listener(session, reason);
      } catch {
        // Do not let one listener prevent other listeners from running.
      }
    }
    return true;
  }

  cleanupExpired(now = Date.now()): number {
    let removed = 0;
    for (const [id, session] of this.sessions.entries()) {
      if (now > session.expiresAt) {
        this.sessions.delete(id);
        removed++;
      }
    }
    return removed;
  }

  getActiveSessionCount(): number {
    this.cleanupExpired();
    let count = 0;
    for (const session of this.sessions.values()) {
      if (!session.revoked) count++;
    }
    return count;
  }
}
