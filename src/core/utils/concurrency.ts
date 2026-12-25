export interface ParsedCookie {
  name: string;
  value: string;
}

/**
 * 解析 Cookie 字符串为键值对数组，忽略空片段、缺少 "=" 或名称为空的条目，
 * 同时保留值中可能包含的 "=" 字符。
 */
export function parseCookieString(cookiesStr: string): ParsedCookie[] {
  if (!cookiesStr) {
    return [];
  }

  const result: ParsedCookie[] = [];
  for (const rawPair of cookiesStr.split(";")) {
    const trimmed = rawPair.trim();
    if (!trimmed) {
      continue;
    }

    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const name = trimmed.slice(0, eqIndex).trim();
    if (!name) {
      continue;
    }

    const value = trimmed.slice(eqIndex + 1).trim();
    result.push({ name, value });
  }

  return result;
}

/**
 * FIFO 异步并发信号量，用于限制短生命周期抓取页面的最大并行数。
 */
export class TaskSemaphore {
  private readonly maxConcurrency: number;
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrency: number) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new Error(
        `maxConcurrency 必须为大于等于 1 的整数，收到: ${maxConcurrency}`,
      );
    }
    this.maxConcurrency = maxConcurrency;
  }

  get active(): number {
    return this.activeCount;
  }

  get pending(): number {
    return this.waiters.length;
  }

  async acquire(): Promise<void> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
      return;
    }

    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      // 直接将槽位交给队首等待者，避免释放后再竞争导致瞬时超额并发
      next();
      return;
    }

    if (this.activeCount > 0) {
      this.activeCount -= 1;
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}

/**
 * 按 key 进行在途合并（in-flight deduplication）与冷却窗口去重。
 * 并发调用同一 key 时复用同一个在途 Promise；执行成功后在冷却窗口内跳过重复触发。
 */
export class CooldownActionDeduplicator {
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<boolean>>();
  private readonly lastCompletedAt = new Map<string, number>();
  private generation = 0;

  constructor(cooldownMs: number, now: () => number = () => Date.now()) {
    if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new Error(`cooldownMs 必须为非负有限数值，收到: ${cooldownMs}`);
    }
    this.cooldownMs = cooldownMs;
    this.now = now;
  }

  async run(key: string, action: () => Promise<void>): Promise<boolean> {
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const lastTime = this.lastCompletedAt.get(key);
    if (lastTime !== undefined && this.now() - lastTime < this.cooldownMs) {
      return false;
    }

    const runGeneration = this.generation;
    const task = (async (): Promise<boolean> => {
      await action();
      if (this.generation === runGeneration) {
        this.lastCompletedAt.set(key, this.now());
      }
      return true;
    })();

    this.inFlight.set(key, task);
    try {
      return await task;
    } finally {
      if (this.inFlight.get(key) === task) {
        this.inFlight.delete(key);
      }
    }
  }

  reset(): void {
    this.generation += 1;
    this.inFlight.clear();
    this.lastCompletedAt.clear();
  }
}
