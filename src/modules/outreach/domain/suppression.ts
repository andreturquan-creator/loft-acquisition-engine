import { normalizeRecipient, type Channel } from './channel.js';
import { invalidMessageInput, outreachDataCorrupt } from './errors.js';

export const SUPPRESSION_REASONS = ['stop_keyword', 'hard_bounce', 'complaint', 'manual'] as const;

export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export function isSuppressionReason(value: unknown): value is SuppressionReason {
  return typeof value === 'string' && (SUPPRESSION_REASONS as readonly string[]).includes(value);
}

export interface SuppressionSnapshot {
  readonly tenantId: string;
  readonly channel: Channel;
  readonly recipient: string;
  readonly reason: SuppressionReason;
  readonly createdAt: Date;
}

/**
 * A recipient's decision to stop receiving a channel's messages.
 *
 * Suppression is stored per tenant and channel rather than globally: a STOP to
 * one contractor must not silently suppress a different contractor's messages.
 * Hard bounces and complaints are recorded here too because re-sending to a
 * complaining address damages the sending domain for every tenant.
 */
export class Suppression {
  private constructor(private readonly snapshot: SuppressionSnapshot) {}

  static create(input: {
    readonly tenantId: string;
    readonly channel: Channel;
    readonly recipient: string;
    readonly reason: SuppressionReason;
    readonly now?: Date;
  }): Suppression {
    if (!isSuppressionReason(input.reason)) {
      throw invalidMessageInput('reason', 'Suppression reason is not supported');
    }
    const recipient = normalizeRecipient(input.channel, input.recipient);
    const now = input.now ?? new Date();
    if (Number.isNaN(now.getTime())) {
      throw invalidMessageInput('createdAt', 'Suppression timestamp is invalid');
    }

    return new Suppression({
      tenantId: input.tenantId,
      channel: input.channel,
      recipient,
      reason: input.reason,
      createdAt: new Date(now.getTime()),
    });
  }

  static reconstitute(snapshot: SuppressionSnapshot): Suppression {
    if (!isSuppressionReason(snapshot.reason)) {
      throw outreachDataCorrupt('suppression.reason');
    }
    try {
      normalizeRecipient(snapshot.channel, snapshot.recipient);
    } catch {
      throw outreachDataCorrupt('suppression.recipient');
    }
    if (Number.isNaN(snapshot.createdAt.getTime())) {
      throw outreachDataCorrupt('suppression.created_at');
    }

    return new Suppression({
      ...snapshot,
      createdAt: new Date(snapshot.createdAt.getTime()),
    });
  }

  get tenantId(): string {
    return this.snapshot.tenantId;
  }

  get channel(): Channel {
    return this.snapshot.channel;
  }

  get recipient(): string {
    return this.snapshot.recipient;
  }

  get reason(): SuppressionReason {
    return this.snapshot.reason;
  }

  get createdAt(): Date {
    return new Date(this.snapshot.createdAt.getTime());
  }

  toSnapshot(): SuppressionSnapshot {
    return { ...this.snapshot, createdAt: new Date(this.snapshot.createdAt.getTime()) };
  }
}
