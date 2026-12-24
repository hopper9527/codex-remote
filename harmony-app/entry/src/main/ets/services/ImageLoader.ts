class ImageJob {
  key: string;
  load: () => Promise<string>;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  epoch: number;
  constructor(key: string, load: () => Promise<string>, resolve: (value: string) => void,
    reject: (error: Error) => void, epoch: number) {
    this.key = key; this.load = load; this.resolve = resolve; this.reject = reject; this.epoch = epoch;
  }
}

// Image bytes live only in bounded process memory, never Preferences or URLs.
export class ImageLoader {
  private cache: Map<string, string> = new Map<string, string>();
  private pending: Map<string, Promise<string>> = new Map<string, Promise<string>>();
  private jobs: ImageJob[] = [];
  private active: number = 0;
  private epoch: number = 0;
  private closed: boolean = false;

  read(key: string, load: () => Promise<string>, force: boolean = false): Promise<string> {
    if (this.closed) return Promise.reject(new Error('连接已关闭。'));
    if (force) this.cache.delete(key);
    const cached = this.cache.get(key);
    if (cached) { this.cache.delete(key); this.cache.set(key, cached); return Promise.resolve(cached); }
    const pending = this.pending.get(key);
    if (pending) return pending;
    if (this.jobs.length >= 12) return Promise.reject(new Error('图片正在加载，请稍后重试。'));
    const result = new Promise<string>((resolve: (value: string) => void, reject: (error: Error) => void) => {
      this.jobs.push(new ImageJob(key, load, resolve, reject, this.epoch));
    });
    this.pending.set(key, result); this.pump();
    return result;
  }

  private pump(): void {
    while (!this.closed && this.active < 2 && this.jobs.length > 0) {
      const job = this.jobs.shift();
      if (job) { this.active++; this.run(job); }
    }
  }

  private async run(job: ImageJob): Promise<void> {
    try {
      const value = await job.load();
      if (this.closed || job.epoch !== this.epoch) throw new Error('电脑连接已改变，请重新查看图片。');
      if (value.length > 2800000) throw new Error('图片过大，请在电脑压缩后重新发送。');
      this.cache.set(job.key, value);
      let size = 0;
      for (const entry of this.cache.values()) size += entry.length;
      while (this.cache.size > 6 || size > 8 * 1024 * 1024) {
        const first = this.cache.keys().next();
        if (first.done) break;
        size -= this.cache.get(first.value)?.length || 0; this.cache.delete(first.value);
      }
      job.resolve(value);
    } catch (error) { job.reject(error as Error); }
    finally {
      if (job.epoch === this.epoch) this.pending.delete(job.key);
      this.active--; this.pump();
    }
  }

  clear(): void {
    this.epoch++; this.cache.clear(); this.pending.clear();
    for (const job of this.jobs) job.reject(new Error('电脑连接已改变，请重新查看图片。'));
    this.jobs = [];
  }
  close(): void { this.closed = true; this.clear(); }
}
