import { normalizeIp } from './session-store.js';

export interface BotGuardOptions {
  /** Maximum requests per refill window per IP (default: 120). */
  bucketCapacity?: number;
  /** Tokens refilled per second per IP (default: 20). */
  refillPerSecond?: number;
}

export interface ClientSignals {
  webdriver?: boolean;
  renderer?: string;
  hz?: number;
}

export interface RiskEvaluationInput {
  ip?: string;
  userAgent?: string;
  clientSignals?: ClientSignals;
}

export interface RiskEvaluationResult {
  ip: string;
  score: number;
  blocked: boolean;
  suspicious: boolean;
  reasons: string[];
}

export interface HoneypotRecord {
  ip: string;
  token: string;
  userAgent: string;
  flaggedAt: number;
  hits: number;
}

interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
}

const SUSPICIOUS_UA_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string; weight: number }> = [
  { pattern: /headlesschrome/i, label: 'HeadlessChrome user-agent', weight: 45 },
  { pattern: /phantomjs/i, label: 'PhantomJS user-agent', weight: 50 },
  { pattern: /selenium|webdriver/i, label: 'WebDriver user-agent', weight: 50 },
  { pattern: /puppeteer|playwright/i, label: 'Automation framework user-agent', weight: 45 },
  { pattern: /scrapy|python-requests|python-urllib|aiohttp/i, label: 'Python scraper user-agent', weight: 40 },
  { pattern: /curl\/|wget\//i, label: 'CLI downloader user-agent', weight: 25 },
];

const HEADLESS_RENDERER_PATTERN = /swiftshader|llvmpipe|software rasterizer|mesa offscreen/i;

export class BotGuard {
  private readonly bucketCapacity: number;
  private readonly refillPerSecond: number;
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly honeypotTraps = new Map<string, HoneypotRecord>();

  constructor(opts?: BotGuardOptions) {
    this.bucketCapacity = Math.max(1, opts?.bucketCapacity ?? 120);
    this.refillPerSecond = Math.max(0.1, opts?.refillPerSecond ?? 20);
  }

  /**
   * Consumes one token from the IP's token bucket.
   * Returns `true` if allowed, `false` if rate-limited.
   */
  consumeRateLimit(rawIp: string | undefined, now = Date.now()): boolean {
    const ip = normalizeIp(rawIp);
    let bucket = this.buckets.get(ip);
    if (!bucket) {
      bucket = { tokens: this.bucketCapacity, lastRefillMs: now };
      this.buckets.set(ip, bucket);
    } else {
      const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
      bucket.tokens = Math.min(
        this.bucketCapacity,
        bucket.tokens + elapsedSec * this.refillPerSecond,
      );
      bucket.lastRefillMs = now;
    }

    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }

  /**
   * Flags an IP in the honeypot scraper trap registry.
   */
  flagHoneypot(rawIp: string | undefined, token = 'unknown', userAgent = ''): HoneypotRecord {
    const ip = normalizeIp(rawIp);
    const existing = this.honeypotTraps.get(ip);
    if (existing) {
      existing.hits += 1;
      existing.token = token;
      existing.userAgent = userAgent;
      existing.flaggedAt = Date.now();
      return existing;
    }
    const record: HoneypotRecord = {
      ip,
      token,
      userAgent,
      flaggedAt: Date.now(),
      hits: 1,
    };
    this.honeypotTraps.set(ip, record);
    return record;
  }

  isBlocked(rawIp: string | undefined): boolean {
    return this.honeypotTraps.has(normalizeIp(rawIp));
  }

  unblockIp(rawIp: string): boolean {
    return this.honeypotTraps.delete(normalizeIp(rawIp));
  }

  getBlockedIps(): string[] {
    return Array.from(this.honeypotTraps.keys());
  }

  getBlockedCount(): number {
    return this.honeypotTraps.size;
  }

  getHoneypotRecord(rawIp: string | undefined): HoneypotRecord | undefined {
    return this.honeypotTraps.get(normalizeIp(rawIp));
  }

  /**
   * Scores client risk based on honeypot trap status, WebDriver flag,
   * software/headless WebGL renderers (SwiftShader), and suspicious User-Agents.
   */
  evaluateRisk(input: RiskEvaluationInput): RiskEvaluationResult {
    const ip = normalizeIp(input.ip);
    const reasons: string[] = [];
    let score = 0;

    const blocked = this.honeypotTraps.has(ip);
    if (blocked) {
      score += 100;
      reasons.push('IP triggered honeypot scraper trap');
    }

    if (input.clientSignals?.webdriver === true) {
      score += 50;
      reasons.push('navigator.webdriver is true');
    }

    if (
      typeof input.clientSignals?.renderer === 'string' &&
      HEADLESS_RENDERER_PATTERN.test(input.clientSignals.renderer)
    ) {
      score += 35;
      reasons.push(`Headless/software GPU renderer detected (${input.clientSignals.renderer})`);
    }

    if (
      typeof input.clientSignals?.hz === 'number' &&
      Number.isFinite(input.clientSignals.hz) &&
      input.clientSignals.hz < 30
    ) {
      score += 15;
      reasons.push(`Abnormally low display refresh rate (${input.clientSignals.hz} Hz)`);
    }

    const ua = input.userAgent ?? '';
    for (const rule of SUSPICIOUS_UA_PATTERNS) {
      if (rule.pattern.test(ua)) {
        score += rule.weight;
        reasons.push(rule.label);
      }
    }

    const clampedScore = Math.min(100, score);
    return {
      ip,
      score: clampedScore,
      blocked,
      suspicious: blocked || clampedScore >= 50,
      reasons,
    };
  }
}
