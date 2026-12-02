import { randomUUID } from "node:crypto";
import type {
  DocumentData,
  DocumentReference,
  Firestore,
} from "firebase-admin/firestore";
import {
  RtdnEventDoc,
  RtdnEventStatus,
  RtdnNotificationName,
  SubscriptionStatus,
} from "../types/subscription.js";

export const RTDN_EVENTS_COLLECTION = "rtdn_demo_events";

export interface ClaimRtdnEventInput {
  readonly messageId: string;
  readonly kind: RtdnEventDoc["kind"];
  readonly packageName: string | null;
  readonly subscriptionId: string | null;
  readonly notificationType: number | null;
  readonly notificationName: RtdnNotificationName | null;
  readonly eventTimeMillis: string | null;
  readonly tokenHash: string | null;
  readonly nowMs: number;
  readonly leaseDurationMs: number;
}

export type ClaimRtdnEventResult =
  | {
      readonly acquired: true;
      readonly attemptCount: number;
      readonly claimId: string;
    }
  | {
      readonly acquired: false;
      readonly reason: "already_processed" | "in_flight";
      readonly existingStatus: RtdnEventStatus;
    };

export interface FinalizeRtdnEventInput {
  readonly status: Exclude<RtdnEventStatus, "PROCESSING">;
  readonly userId?: string | null;
  readonly applied?: boolean;
  readonly resultingStatus?: SubscriptionStatus | null;
  readonly entitled?: boolean | null;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly completedAt?: string | null;
  readonly updatedAt: string;
}

export interface RtdnEventStore {
  claimEvent(input: ClaimRtdnEventInput): Promise<ClaimRtdnEventResult>;
  finalizeEvent(
    messageId: string,
    claimId: string,
    input: FinalizeRtdnEventInput,
  ): Promise<boolean>;
}

const TERMINAL_STATUSES: ReadonlySet<RtdnEventStatus> = new Set<RtdnEventStatus>([
  "PROCESSED",
  "PROCESSED_TEST",
  "UNMAPPED_TOKEN",
  "IGNORED_WRONG_PACKAGE",
  "IGNORED_MALFORMED",
  "IGNORED_UNKNOWN_PRODUCT",
  "FAILED_PERMANENT",
]);

export class FirestoreRtdnEventStore implements RtdnEventStore {
  constructor(private readonly firestore: Firestore) {}

  async claimEvent(input: ClaimRtdnEventInput): Promise<ClaimRtdnEventResult> {
    const eventRef = this.firestore
      .collection(RTDN_EVENTS_COLLECTION)
      .doc(input.messageId) as DocumentReference<DocumentData>;
    const nowIso = new Date(input.nowMs).toISOString();
    const claimId = randomUUID();

    return this.firestore.runTransaction(async (transaction) => {
      const snap = await transaction.get(eventRef);
      const existing = snap.exists
        ? (snap.data() as Partial<RtdnEventDoc> | undefined)
        : undefined;

      if (existing?.status) {
        if (TERMINAL_STATUSES.has(existing.status)) {
          return {
            acquired: false,
            reason: "already_processed",
            existingStatus: existing.status,
          };
        }

        if (
          existing.status === "PROCESSING" &&
          typeof existing.leaseExpiresAtMs === "number" &&
          existing.leaseExpiresAtMs > input.nowMs
        ) {
          return {
            acquired: false,
            reason: "in_flight",
            existingStatus: existing.status,
          };
        }
      }

      const attemptCount = (existing?.attemptCount ?? 0) + 1;
      const doc: RtdnEventDoc = {
        source: "pubsub_rtdn",
        messageId: input.messageId,
        status: "PROCESSING",
        kind: input.kind,
        packageName: input.packageName,
        subscriptionId: input.subscriptionId,
        notificationType: input.notificationType,
        notificationName: input.notificationName,
        eventTimeMillis: input.eventTimeMillis,
        tokenHash: input.tokenHash,
        userId: null,
        applied: false,
        resultingStatus: null,
        entitled: null,
        errorCode: null,
        errorMessage: null,
        attemptCount,
        activeClaimId: claimId,
        leaseExpiresAtMs: input.nowMs + input.leaseDurationMs,
        receivedAt: existing?.receivedAt || nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };

      transaction.set(eventRef, doc);
      return { acquired: true, attemptCount, claimId };
    });
  }

  /**
   * Finalizes an event only if the document is still in PROCESSING for the
   * caller's `claimId`, preventing stale workers from overwriting newer claims.
   */
  async finalizeEvent(
    messageId: string,
    claimId: string,
    input: FinalizeRtdnEventInput,
  ): Promise<boolean> {
    const eventRef = this.firestore
      .collection(RTDN_EVENTS_COLLECTION)
      .doc(messageId) as DocumentReference<DocumentData>;

    return this.firestore.runTransaction(async (transaction) => {
      const snap = await transaction.get(eventRef);
      if (!snap.exists) {
        return false;
      }

      const existing = snap.data() as Partial<RtdnEventDoc> | undefined;
      if (
        existing?.status !== "PROCESSING" ||
        existing.activeClaimId !== claimId
      ) {
        return false;
      }

      transaction.update(eventRef, {
        status: input.status,
        userId: input.userId ?? null,
        applied: input.applied ?? false,
        resultingStatus: input.resultingStatus ?? null,
        entitled: input.entitled ?? null,
        errorCode: input.errorCode ?? null,
        errorMessage: input.errorMessage ?? null,
        activeClaimId: null,
        leaseExpiresAtMs: null,
        updatedAt: input.updatedAt,
        completedAt: input.completedAt ?? null,
      });

      return true;
    });
  }
}
