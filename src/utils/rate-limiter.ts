import { createLogger } from './logger.js';

const logger = createLogger('rate-limiter');

export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly maxTokens: number,
    private readonly refillPerSecond: number,
  ) {
    this.tokens = maxTokens;
    this.lastRefill = Date.now();
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.maxTokens, this.tokens + elapsed * this.refillPerSecond);
    this.lastRefill = now;
  }

  async consume(count = 1): Promise<void> {
    this.refill();
    if (this.tokens < count) {
      const waitMs = Math.ceil(((count - this.tokens) / this.refillPerSecond) * 1000);
      logger.debug(`Rate limit reached, waiting ${waitMs}ms`);
      await new Promise(r => setTimeout(r, waitMs));
      this.refill();
    }
    this.tokens -= count;
  }
}

export async function rateLimitedFetch(
  url: string | URL,
  options: RequestInit,
  limiter?: TokenBucket,
  maxRetries = 3,
): Promise<Response> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (limiter) await limiter.consume();

    const res = await fetch(url, options);

    if (res.status === 429) {
      const retryAfter = parseInt(res.headers.get('Retry-After') || '5', 10);
      logger.warn(`429 rate limited (${url}) retrying after ${retryAfter}s (attempt ${attempt + 1}/${maxRetries})`);
      await new Promise(r => setTimeout(r, retryAfter * 1000));
      continue;
    }

    return res;
  }

  throw new Error(`Rate limit exceeded after ${maxRetries} retries`);
}
