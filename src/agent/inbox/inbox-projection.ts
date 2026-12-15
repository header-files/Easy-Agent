import type { FollowUpExecutionSnapshot } from '../../harness/contracts/agent/index.ts';
import type { InboxRecordEnvelope } from '../../runtime/persistence/index.ts';
import { configSnapshot, resolveConfig } from '../session-config.ts';
import {
  InboxError,
  type InboxItemProjection,
  type InboxLease,
} from './inbox-types.ts';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function instant(value: unknown): value is string {
  return nonempty(value) && Number.isFinite(Date.parse(value));
}

function executionSnapshot(
  payload: Record<string, unknown>,
): FollowUpExecutionSnapshot {
  const content = payload.content;
  const config = payload.config;
  const explicitActivationId = payload.explicitActivationId;
  if (
    typeof content !== 'string' ||
    !record(config) ||
    (explicitActivationId !== undefined && !nonempty(explicitActivationId))
  ) {
    throw new InboxError('corrupt_projection');
  }
  try {
    return Object.freeze({
      input: content,
      loop:
        payload.loop === 'default' ? ('default' as const) : ('custom' as const),
      config: resolveConfig({}, configSnapshot(config, false)),
      ...(explicitActivationId === undefined ? {} : { explicitActivationId }),
    });
  } catch {
    throw new InboxError('corrupt_projection');
  }
}

function lease(payload: Record<string, unknown>): InboxLease {
  if (
    !nonempty(payload.leaseId) ||
    !nonempty(payload.ownerId) ||
    !instant(payload.expiresAt)
  ) {
    throw new InboxError('corrupt_projection');
  }
  return Object.freeze({
    leaseId: payload.leaseId,
    ownerId: payload.ownerId,
    expiresAt: payload.expiresAt,
  });
}

/** Pure replay of append-only Inbox facts. */
export function projectInbox(
  records: readonly InboxRecordEnvelope[],
): Map<string, InboxItemProjection> {
  const items = new Map<string, InboxItemProjection>();
  const ordered = [...records].sort((a, b) => a.sequence - b.sequence);
  let lastSequence = 0;
  for (const fact of ordered) {
    if (fact.sequence <= lastSequence)
      throw new InboxError('corrupt_projection');
    lastSequence = fact.sequence;
    const payload = record(fact.payload)
      ? fact.payload
      : (() => {
          throw new InboxError('corrupt_projection');
        })();
    const current = items.get(fact.inboxItemId);
    if (fact.type === 'CREATED') {
      if (
        current ||
        (payload.type !== 'FOLLOW_UP' && payload.type !== 'STEER')
      ) {
        throw new InboxError('corrupt_projection');
      }
      const execution = executionSnapshot(payload);
      const rawTargetExecutionId = payload.targetExecutionId;
      const rawSourceSteerInboxItemId = payload.sourceSteerInboxItemId;
      if (
        (payload.type === 'STEER' && !nonempty(rawTargetExecutionId)) ||
        (payload.type === 'FOLLOW_UP' && rawTargetExecutionId !== undefined) ||
        (rawSourceSteerInboxItemId !== undefined &&
          (!nonempty(rawSourceSteerInboxItemId) ||
            payload.type !== 'FOLLOW_UP'))
      ) {
        throw new InboxError('corrupt_projection');
      }
      const targetExecutionId = nonempty(rawTargetExecutionId)
        ? rawTargetExecutionId
        : undefined;
      const sourceSteerInboxItemId = nonempty(rawSourceSteerInboxItemId)
        ? rawSourceSteerInboxItemId
        : undefined;
      items.set(
        fact.inboxItemId,
        Object.freeze({
          inboxItemId: fact.inboxItemId,
          sessionId: fact.sessionId,
          type: payload.type,
          content: execution.input,
          execution,
          ...(targetExecutionId === undefined ? {} : { targetExecutionId }),
          ...(sourceSteerInboxItemId === undefined
            ? {}
            : { sourceSteerInboxItemId }),
          createdAt: fact.timestamp,
          createdSequence: fact.sequence,
          status: 'PENDING',
        }),
      );
      continue;
    }
    if (!current || current.sessionId !== fact.sessionId) {
      throw new InboxError('corrupt_projection');
    }
    if (fact.type === 'CLAIMED') {
      if (current.status === 'CONSUMED' || current.status === 'CANCELLED') {
        throw new InboxError('corrupt_projection');
      }
      const nextLease = lease(payload);
      items.set(
        fact.inboxItemId,
        Object.freeze({ ...current, status: 'CLAIMED', lease: nextLease }),
      );
      continue;
    }
    if (fact.type === 'LEASE_RENEWED') {
      const nextLease = lease(payload);
      if (
        current.status !== 'CLAIMED' ||
        current.lease === undefined ||
        current.lease.leaseId !== nextLease.leaseId ||
        current.lease.ownerId !== nextLease.ownerId ||
        Date.parse(nextLease.expiresAt) <= Date.parse(current.lease.expiresAt)
      ) {
        throw new InboxError('corrupt_projection');
      }
      items.set(
        fact.inboxItemId,
        Object.freeze({ ...current, lease: nextLease }),
      );
      continue;
    }
    if (fact.type === 'RELEASED') {
      if (
        current.status !== 'CLAIMED' ||
        current.lease === undefined ||
        payload.leaseId !== current.lease.leaseId ||
        payload.ownerId !== current.lease.ownerId
      ) {
        throw new InboxError('corrupt_projection');
      }
      const pending = { ...current, status: 'PENDING' as const };
      delete pending.lease;
      items.set(fact.inboxItemId, Object.freeze(pending));
      continue;
    }
    if (fact.type === 'CONSUMED') {
      const baseInvalid =
        current.status !== 'CLAIMED' ||
        current.lease === undefined ||
        payload.leaseId !== current.lease.leaseId ||
        payload.ownerId !== current.lease.ownerId;
      if (baseInvalid) {
        throw new InboxError('corrupt_projection');
      }
      let consumed: InboxItemProjection;
      if (current.type === 'FOLLOW_UP') {
        if (!nonempty(payload.executionId) || payload.outcome !== undefined) {
          throw new InboxError('corrupt_projection');
        }
        consumed = {
          ...current,
          status: 'CONSUMED' as const,
          executionId: payload.executionId,
        };
      } else if (
        payload.outcome === 'ACCEPTED' &&
        nonempty(payload.targetExecutionId) &&
        payload.targetExecutionId === current.targetExecutionId
      ) {
        consumed = {
          ...current,
          status: 'CONSUMED' as const,
          steerResult: {
            status: 'ACCEPTED',
            targetExecutionId: payload.targetExecutionId,
          },
        };
      } else if (
        payload.outcome === 'REROUTED' &&
        nonempty(payload.targetExecutionId) &&
        payload.targetExecutionId === current.targetExecutionId &&
        nonempty(payload.derivedFollowUpInboxItemId)
      ) {
        consumed = {
          ...current,
          status: 'CONSUMED' as const,
          steerResult: {
            status: 'REROUTED',
            targetExecutionId: payload.targetExecutionId,
            derivedFollowUpInboxItemId: payload.derivedFollowUpInboxItemId,
          },
        };
      } else {
        throw new InboxError('corrupt_projection');
      }
      const { lease: _lease, ...withoutLease } = consumed;
      void _lease;
      items.set(fact.inboxItemId, Object.freeze(withoutLease));
      continue;
    }
    if (fact.type === 'CANCELLED') {
      if (
        current.status === 'CONSUMED' ||
        current.status === 'CANCELLED' ||
        (payload.reason !== undefined && typeof payload.reason !== 'string')
      ) {
        throw new InboxError('corrupt_projection');
      }
      const cancelled = {
        ...current,
        status: 'CANCELLED' as const,
        cancelledAt: fact.timestamp,
        ...(payload.reason === undefined
          ? {}
          : { cancellationReason: payload.reason }),
      };
      delete cancelled.lease;
      items.set(fact.inboxItemId, Object.freeze(cancelled));
    }
  }
  return items;
}

export function effectiveInboxStatus(
  item: InboxItemProjection,
  now: number,
): 'PENDING' | 'CLAIMED' | 'CONSUMED' | 'CANCELLED' {
  if (item.status !== 'CLAIMED' || item.lease === undefined) return item.status;
  return Date.parse(item.lease.expiresAt) <= now ? 'PENDING' : 'CLAIMED';
}
