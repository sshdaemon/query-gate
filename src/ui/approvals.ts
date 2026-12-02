// Batch approvals live only in the page server's memory. Nothing written to the history store
// can create one: each needs a fresh Touch ID assertion, and each is bound to the exact SQL of
// every request it covers.

export interface Approvable {
  id: number;
  hash: string;
}

const CHALLENGE_TTL_MS = 2 * 60_000;

export class Approvals {
  private pending = new Map<
    number,
    { challenge: string; hashes: Map<number, string>; expires: number }
  >();
  private approved = new Map<number, Map<number, string>>();

  begin(batchId: number, challenge: string, requests: Approvable[]): void {
    this.pending.set(batchId, {
      challenge,
      hashes: new Map(requests.map(r => [r.id, r.hash])),
      expires: Date.now() + CHALLENGE_TTL_MS,
    });
  }

  /** The challenge handed out for this batch, if it is still fresh. Single use. */
  takeChallenge(batchId: number): { challenge: string; hashes: Map<number, string> } | undefined {
    const p = this.pending.get(batchId);
    this.pending.delete(batchId);
    if (!p || p.expires < Date.now()) return undefined;
    return { challenge: p.challenge, hashes: p.hashes };
  }

  /**
   * Records the approval after the assertion verified, provided the batch still holds exactly
   * the requests and SQL that were shown when the challenge was issued.
   */
  grant(batchId: number, shown: Map<number, string>, current: Approvable[]): string | null {
    const same = current.length === shown.size && current.every(r => shown.get(r.id) === r.hash);
    if (!same)
      return 'The batch changed while you were approving it. Look at it again and approve again.';
    this.approved.set(batchId, new Map(shown));
    return null;
  }

  /** Why this request can't run under the batch's approval, or null when it can. */
  check(batchId: number, requestId: number, hash: string): string | null {
    const hashes = this.approved.get(batchId);
    if (!hashes) return "This batch isn't approved yet.";
    const approvedHash = hashes.get(requestId);
    if (approvedHash === undefined)
      return 'This query was added after the batch was approved. Approve the batch again.';
    if (approvedHash !== hash)
      return 'This query changed after the batch was approved. Approve the batch again.';
    return null;
  }

  covers(batchId: number, requestId: number, hash: string): boolean {
    return this.check(batchId, requestId, hash) === null;
  }

  isApproved(batchId: number): boolean {
    return this.approved.has(batchId);
  }

  clear(batchId: number): void {
    this.approved.delete(batchId);
    this.pending.delete(batchId);
  }

  clearAll(): void {
    this.approved.clear();
    this.pending.clear();
  }
}
