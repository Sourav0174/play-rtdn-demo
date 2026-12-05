import { createHash } from "node:crypto";
import type {
  DocumentData,
  DocumentReference,
  Firestore,
} from "firebase-admin/firestore";
import { PlayVerificationError } from "../types/errors.js";
import {
  AcknowledgementResult,
  MappedSubscriptionState,
  PurchaseTokenMappingDoc,
  SubscriptionEntitlementDoc,
} from "../types/subscription.js";
import { RTDN_EVENTS_COLLECTION } from "./rtdnEventStore.js";

export const SUBSCRIPTIONS_COLLECTION = "subscriptions";
export const PURCHASE_TOKEN_MAPPINGS_COLLECTION = "purchaseTokenMappings";

export function hashPurchaseToken(purchaseToken: string): string {
  return createHash("sha256").update(purchaseToken).digest("hex");
}

export interface RtdnClaimFence {
  readonly eventId: string;
  readonly claimId: string;
  readonly collectionName?: string;
}

export interface SaveVerifiedSubscriptionInput {
  readonly userId: string;
  readonly packageName: string;
  readonly purchaseToken: string;
  readonly mapped: MappedSubscriptionState;
  readonly verifiedAt: string;
  readonly claimFence?: RtdnClaimFence;
}

export interface SaveVerifiedSubscriptionResult {
  readonly applied: boolean;
  readonly staleClaim?: boolean;
  readonly tokenHash: string;
  readonly entitlement: SubscriptionEntitlementDoc;
}

export interface SubscriptionEntitlementStore {
  getPurchaseTokenMapping(
    tokenHash: string,
  ): Promise<PurchaseTokenMappingDoc | null>;

  saveVerifiedSubscription(
    input: SaveVerifiedSubscriptionInput,
  ): Promise<SaveVerifiedSubscriptionResult>;

  updateAcknowledgementResult(
    userId: string,
    tokenHash: string,
    acknowledgement: AcknowledgementResult,
    updatedAt: string,
  ): Promise<boolean>;
}

function isIncomingStaleForSameToken(
  current: Partial<SubscriptionEntitlementDoc>,
  incoming: SubscriptionEntitlementDoc,
): boolean {
  // EXPIRED and PENDING_PURCHASE_CANCELED are terminal for a purchase token in
  // Google Play; an older pre-revocation response must not re-enable it.
  if (
    current.status === "EXPIRED" ||
    current.status === "PENDING_PURCHASE_CANCELED"
  ) {
    return incoming.status !== current.status;
  }

  // Revocation or early termination shortens Play's expiryTime to the
  // revocation timestamp, so never reject incoming terminal revocations.
  if (
    incoming.status === "EXPIRED" ||
    incoming.status === "PENDING_PURCHASE_CANCELED"
  ) {
    return false;
  }

  if (
    current.expiryTimeMillis !== undefined &&
    current.expiryTimeMillis !== null
  ) {
    if (
      incoming.expiryTimeMillis === null ||
      incoming.expiryTimeMillis < current.expiryTimeMillis
    ) {
      return true;
    }
  }
  return false;
}

function shouldReplaceDifferentToken(
  current: Partial<SubscriptionEntitlementDoc>,
  incoming: SubscriptionEntitlementDoc,
  linkedTokenHash: string | null,
): boolean {
  if (linkedTokenHash && current.tokenHash === linkedTokenHash) {
    return true;
  }

  if (
    incoming.startTimeMillis !== null &&
    current.startTimeMillis !== undefined &&
    current.startTimeMillis !== null
  ) {
    if (incoming.startTimeMillis < current.startTimeMillis) {
      return false;
    }
    if (incoming.startTimeMillis > current.startTimeMillis) {
      return !current.entitled || incoming.entitled;
    }
  }

  if (current.entitled === false && incoming.entitled === true) {
    return true;
  }

  return false;
}

export class FirestoreSubscriptionStore implements SubscriptionEntitlementStore {
  constructor(private readonly firestore: Firestore) {}

  async getPurchaseTokenMapping(
    tokenHash: string,
  ): Promise<PurchaseTokenMappingDoc | null> {
    const snap = await this.firestore
      .collection(PURCHASE_TOKEN_MAPPINGS_COLLECTION)
      .doc(tokenHash)
      .get();

    if (!snap.exists) {
      return null;
    }

    return (snap.data() as PurchaseTokenMappingDoc | undefined) ?? null;
  }

  async saveVerifiedSubscription(
    input: SaveVerifiedSubscriptionInput,
  ): Promise<SaveVerifiedSubscriptionResult> {
    const tokenHash = hashPurchaseToken(input.purchaseToken);
    const rawLinkedHash = input.mapped.linkedPurchaseToken
      ? hashPurchaseToken(input.mapped.linkedPurchaseToken)
      : null;
    const linkedTokenHash =
      rawLinkedHash && rawLinkedHash !== tokenHash ? rawLinkedHash : null;

    const mappingRef = this.firestore
      .collection(PURCHASE_TOKEN_MAPPINGS_COLLECTION)
      .doc(tokenHash) as DocumentReference<DocumentData>;
    const linkedMappingRef = linkedTokenHash
      ? (this.firestore
          .collection(PURCHASE_TOKEN_MAPPINGS_COLLECTION)
          .doc(linkedTokenHash) as DocumentReference<DocumentData>)
      : null;
    const subscriptionRef = this.firestore
      .collection(SUBSCRIPTIONS_COLLECTION)
      .doc(input.userId) as DocumentReference<DocumentData>;
    const claimFenceRef = input.claimFence
      ? (this.firestore
          .collection(input.claimFence.collectionName ?? RTDN_EVENTS_COLLECTION)
          .doc(input.claimFence.eventId) as DocumentReference<DocumentData>)
      : null;

    const initialAckOutcome =
      input.mapped.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"
        ? "ACKNOWLEDGED"
        : input.mapped.entitled
          ? "PENDING"
          : "NOT_REQUIRED";

    const candidateEntitlement: SubscriptionEntitlementDoc = {
      userId: input.userId,
      packageName: input.packageName,
      productId: input.mapped.productId,
      basePlanId: input.mapped.basePlanId,
      offerId: input.mapped.offerId,
      status: input.mapped.status,
      playSubscriptionState: input.mapped.playSubscriptionState,
      entitled: input.mapped.entitled,
      autoRenewing: input.mapped.autoRenewing,
      startTimeMillis: input.mapped.startTimeMillis,
      expiryTimeMillis: input.mapped.expiryTimeMillis,
      acknowledgementState: input.mapped.acknowledgementState,
      acknowledgementResult: initialAckOutcome,
      latestOrderId: input.mapped.latestOrderId,
      tokenHash,
      linkedTokenHash,
      isTestPurchase: input.mapped.isTestPurchase,
      verifiedAt: input.verifiedAt,
      updatedAt: input.verifiedAt,
    };

    return this.firestore.runTransaction(async (transaction) => {
      // Read all relevant documents before any transaction writes.
      const claimFenceSnap = claimFenceRef
        ? await transaction.get(claimFenceRef)
        : null;
      const mappingSnap = await transaction.get(mappingRef);
      const linkedMappingSnap = linkedMappingRef
        ? await transaction.get(linkedMappingRef)
        : null;
      const currentSubSnap = await transaction.get(subscriptionRef);

      const currentSub = currentSubSnap.exists
        ? (currentSubSnap.data() as SubscriptionEntitlementDoc | undefined)
        : undefined;

      if (input.claimFence && claimFenceSnap?.exists) {
        const eventData = claimFenceSnap.data() as
          | { status?: unknown; activeClaimId?: unknown }
          | undefined;
        if (
          eventData?.status !== "PROCESSING" ||
          eventData.activeClaimId !== input.claimFence.claimId
        ) {
          return {
            applied: false,
            staleClaim: true,
            tokenHash,
            entitlement: currentSub ?? candidateEntitlement,
          };
        }
      }

      const existingMapping = mappingSnap.exists
        ? (mappingSnap.data() as Partial<PurchaseTokenMappingDoc> | undefined)
        : undefined;

      if (existingMapping?.userId && existingMapping.userId !== input.userId) {
        throw new PlayVerificationError(
          "TOKEN_OWNERSHIP_CONFLICT",
          "This purchase token is already associated with another account.",
        );
      }

      const existingLinkedMapping = linkedMappingSnap?.exists
        ? (linkedMappingSnap.data() as Partial<PurchaseTokenMappingDoc> | undefined)
        : undefined;

      if (
        existingLinkedMapping?.userId &&
        existingLinkedMapping.userId !== input.userId
      ) {
        throw new PlayVerificationError(
          "TOKEN_OWNERSHIP_CONFLICT",
          "The linked purchase token belongs to another account.",
        );
      }

      const isSupersededByMapping = Boolean(
        existingMapping?.supersededByTokenHash &&
          existingMapping.supersededByTokenHash !== tokenHash,
      );
      const isSupersededByCurrentSub = Boolean(
        currentSub &&
          currentSub.tokenHash !== tokenHash &&
          currentSub.linkedTokenHash === tokenHash,
      );

      if (isSupersededByMapping || isSupersededByCurrentSub) {
        if (!currentSub) {
          throw new PlayVerificationError(
            "SUPERSEDED_PURCHASE_TOKEN",
            "This purchase token has been superseded by a newer subscription.",
          );
        }
        return {
          applied: false,
          tokenHash,
          entitlement: currentSub,
        };
      }

      let shouldUpdateSubscription = true;
      let entitlementToPersist = candidateEntitlement;

      if (currentSub) {
        if (currentSub.tokenHash === tokenHash) {
          if (isIncomingStaleForSameToken(currentSub, candidateEntitlement)) {
            shouldUpdateSubscription = false;
          } else if (
            currentSub.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" &&
            candidateEntitlement.acknowledgementState !==
              "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"
          ) {
            entitlementToPersist = {
              ...candidateEntitlement,
              acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
              acknowledgementResult: "ACKNOWLEDGED",
            };
          }
        } else {
          shouldUpdateSubscription = shouldReplaceDifferentToken(
            currentSub,
            candidateEntitlement,
            linkedTokenHash,
          );
        }
      }

      // If this purchase supersedes an active different token in subscriptions/{uid},
      // read that old mapping before performing any writes so we can mark it superseded.
      const previousSubMappingRef =
        shouldUpdateSubscription &&
        currentSub?.tokenHash &&
        currentSub.tokenHash !== tokenHash &&
        currentSub.tokenHash !== linkedTokenHash
          ? (this.firestore
              .collection(PURCHASE_TOKEN_MAPPINGS_COLLECTION)
              .doc(currentSub.tokenHash) as DocumentReference<DocumentData>)
          : null;

      const previousSubMappingSnap = previousSubMappingRef
        ? await transaction.get(previousSubMappingRef)
        : null;

      const mappingDoc: PurchaseTokenMappingDoc = {
        tokenHash,
        userId: input.userId,
        packageName: input.packageName,
        productId: input.mapped.productId,
        latestOrderId:
          shouldUpdateSubscription || !existingMapping?.latestOrderId
            ? input.mapped.latestOrderId
            : existingMapping.latestOrderId,
        linkedTokenHash: linkedTokenHash ?? existingMapping?.linkedTokenHash ?? null,
        supersededByTokenHash: existingMapping?.supersededByTokenHash ?? null,
        createdAt: existingMapping?.createdAt || input.verifiedAt,
        updatedAt: input.verifiedAt,
      };

      transaction.set(mappingRef, mappingDoc);

      if (linkedMappingRef && linkedMappingSnap?.exists && existingLinkedMapping) {
        transaction.set(linkedMappingRef, {
          ...existingLinkedMapping,
          supersededByTokenHash: tokenHash,
          updatedAt: input.verifiedAt,
        });
      }

      if (
        previousSubMappingRef &&
        previousSubMappingSnap?.exists
      ) {
        const prevData = previousSubMappingSnap.data() as
          | Partial<PurchaseTokenMappingDoc>
          | undefined;
        if (prevData && (!prevData.userId || prevData.userId === input.userId)) {
          transaction.set(previousSubMappingRef, {
            ...prevData,
            supersededByTokenHash: tokenHash,
            updatedAt: input.verifiedAt,
          });
        }
      }

      if (shouldUpdateSubscription) {
        transaction.set(subscriptionRef, entitlementToPersist);
        return {
          applied: true,
          tokenHash,
          entitlement: entitlementToPersist,
        };
      }

      return {
        applied: false,
        tokenHash,
        entitlement: currentSub!,
      };
    });
  }

  async updateAcknowledgementResult(
    userId: string,
    tokenHash: string,
    acknowledgement: AcknowledgementResult,
    updatedAt: string,
  ): Promise<boolean> {
    const subscriptionRef = this.firestore
      .collection(SUBSCRIPTIONS_COLLECTION)
      .doc(userId) as DocumentReference<DocumentData>;

    return this.firestore.runTransaction(async (transaction) => {
      const snap = await transaction.get(subscriptionRef);
      if (!snap.exists) {
        return false;
      }

      const existing = snap.data() as
        | Partial<SubscriptionEntitlementDoc>
        | undefined;
      if (!existing || existing.tokenHash !== tokenHash) {
        return false;
      }

      const updatePayload: Record<string, unknown> = {
        acknowledgementResult: acknowledgement.state,
        updatedAt,
      };

      if (acknowledgement.state === "ACKNOWLEDGED") {
        updatePayload.acknowledgementState = "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED";
      }

      transaction.update(subscriptionRef, updatePayload);
      return true;
    });
  }
}
