// Read tickets isolate old foreground/view requests from the current screen.
// This class never cancels a request or changes any write-result lock.
export class ReadRecovery {
  failures: number = 0;
  private sequence: number = 0;
  private active: number = 0;
  private scope: string = '';
  private nextAutomaticAt: number = 0;
  private random: () => number;

  constructor(random: () => number = Math.random) { this.random = random; }

  invalidate(): void {
    this.active = 0; this.scope = ''; this.failures = 0; this.nextAutomaticAt = 0;
  }

  begin(scope: string, now: number, automatic: boolean): number {
    if (scope !== this.scope) { this.invalidate(); this.scope = scope; }
    if (this.active !== 0 || (automatic && now < this.nextAutomaticAt)) return 0;
    this.active = ++this.sequence;
    return this.active;
  }

  isCurrent(ticket: number): boolean { return ticket !== 0 && ticket === this.active; }

  succeeded(ticket: number): boolean {
    if (!this.isCurrent(ticket)) return false;
    this.failures = 0; this.nextAutomaticAt = 0;
    return true;
  }

  failed(ticket: number, now: number, retryable: boolean = true): boolean {
    if (!this.isCurrent(ticket)) return false;
    this.failures = Math.min(5, this.failures + 1);
    const base = 2000 * Math.pow(2, this.failures - 1);
    const jitter = 1 + Math.max(0, Math.min(1, this.random())) * 0.2;
    this.nextAutomaticAt = retryable ? now + Math.min(20000, Math.round(base * jitter)) : Infinity;
    return true;
  }

  finish(ticket: number): void { if (this.isCurrent(ticket)) this.active = 0; }
}
