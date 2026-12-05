import { logger as firebaseLogger } from "firebase-functions/v2";
import {
  DEFAULT_MAX_RTDN_ATTEMPTS,
  PlayConfig,
  playConfig,
} from "../config/playConfig.js";
import { PlayVerificationError } from "../types/errors.js";
import {
  PlayRtdnMessage,
  RtdnEventStatus,
  RtdnNotificationName,
  SubscriptionStatus,
} from "../types/subscription.js";
import {
  AndroidPublisherGateway,
  GoogleAndroidPublisherGateway,
} from "./androidPublisherService.js";
import { db } from "./firebaseAdmin.js";
import {
  FirestoreRtdnEventStore,
  RtdnEventStore,
} from "./rtdnEventStore.js";
import { mapSubscriptionPurchaseV2 } from "./subscriptionStateMapper.js";
import {
  FirestoreSubscriptionStore,
  hashPurchaseToken,
  SubscriptionEntitlementStore,
} from "./subscriptionStore.js";

const DEFAULT_LEASE_DURATION_MS = 120_000;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TOKEN_WHITESPACE_PATTERN = /\s/;

const RTDN_NOTIFICATION_NAMES: Record<number, RtdnNotificationName> = {
  1: "SUBSCRIPTION_RECOVERED",
  2: "SUBSCRIPTION_RENEWED",
  3: "SUBSCRIPTION_CANCELED",
  4: "SUBSCRIPTION_PURCHASED",
  5: "SUBSCRIPTION_ON_HOLD",
  6: "SUBSCRIPTION_IN_GRACE_PERIOD",
  7: "SUBSCRIPTION_RESTARTED",
  8: "SUBSCRIPTION_PRICE_CHANGE_CONFIRMED",
  9: "SUBSCRIPTION_DEFERRED",
  10: "SUBSCRIPTION_PAUSED",
  11: "SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED",
  12: "SUBSCRIPTION_REVOKED",
  13: "SUBSCRIPTION_EXPIRED",
  20: "SUBSCRIPTION_PENDING_PURCHASE_CANCELED",
};

export interface RtdnMessageEnvelope {
  readonly messageId: string;
  readonly data?: string;
}

export interface RtdnServiceDeps {
  readonly config?: PlayConfig;
  readonly gateway?: AndroidPublisherGateway;
  readonly store?: SubscriptionEntitlementStore;
  readonly eventStore?: RtdnEventStore;
  readonly nowMs?: () => number;
  readonly leaseDurationMs?: number;
  readonly maxAttempts?: number;
}

export interface ProcessRtdnResult {
  readonly messageId: string;
  readonly outcome:
    | RtdnEventStatus
    | "DUPLICATE_SKIPPED"
    | "DUPLICATE_IN_FLIGHT"
    | "STALE_CLAIM_IGNORED";
  readonly applied: boolean;
  readonly userId: string | null;
  readonly status: SubscriptionStatus | null;
  readonly entitled: boolean | null;
}

type DecodedRtdnPayload =
  | {
      readonly ok: true;
      readonly payload: PlayRtdnMessage;
    }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

export function classifyRtdnNotificationType(
  notificationType: number | null | undefined,
): RtdnNotificationName {
  if (typeof notificationType !== "number") {
    return "UNKNOWN";
  }
  return RTDN_NOTIFICATION_NAMES[notificationType] ?? "UNKNOWN";
}

function decodeBase64JsonPayload(base64Data: string | undefined): DecodedRtdnPayload {
  if (typeof base64Data !== "string") {
    return {
      ok: false,
      errorCode: "EMPTY_PAYLOAD",
      errorMessage: "Pub/Sub message data is missing.",
    };
  }

  const normalized = base64Data.replace(/\s+/g, "");
  if (normalized.length === 0 || !BASE64_PATTERN.test(normalized)) {
    return {
      ok: false,
      errorCode: "INVALID_BASE64",
      errorMessage: "Pub/Sub message data is not valid base64.",
    };
  }

  try {
    const decodedText = Buffer.from(normalized, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(decodedText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        errorCode: "INVALID_JSON_OBJECT",
        errorMessage: "Decoded RTDN payload must be a JSON object.",
      };
    }

    const candidate = parsed as Partial<PlayRtdnMessage>;
    if (typeof candidate.packageName !== "string" || candidate.packageName.trim().length === 0) {
      return {
        ok: false,
        errorCode: "MISSING_PACKAGE_NAME",
        errorMessage: "RTDN payload is missing packageName.",
      };
    }

    return {
      ok: true,
      payload: {
        ...candidate,
        packageName: candidate.packageName.trim(),
      },
    };
  } catch {
    return {
      ok: false,
      errorCode: "INVALID_JSON",
      errorMessage: "Decoded RTDN payload is not valid JSON.",
    };
  }
}

function isTransientVerificationError(error: unknown): boolean {
  if (error instanceof PlayVerificationError) {
    return (
      error.code === "PLAY_API_UNAVAILABLE" ||
      error.code === "PLAY_API_AUTH_ERROR"
    );
  }
  return true;
}

function sanitizeErrorMessage(message: string, rawToken?: string): string {
  const redacted = rawToken ? message.split(rawToken).join("[REDACTED]") : message;
  return redacted.length > 500 ? `${redacted.slice(0, 497)}...` : redacted;
}

export async function processRtdnMessage(
  envelope: RtdnMessageEnvelope,
  deps: RtdnServiceDeps = {},
): Promise<ProcessRtdnResult> {
  const config = deps.config ?? playConfig;
  const gateway = deps.gateway ?? new GoogleAndroidPublisherGateway();
  const store = deps.store ?? new FirestoreSubscriptionStore(db);
  const eventStore = deps.eventStore ?? new FirestoreRtdnEventStore(db);
  const getNowMs = deps.nowMs ?? (() => Date.now());
  const leaseDurationMs = deps.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;

  const messageId = envelope.messageId?.trim();
  if (!messageId) {
    throw new Error("Pub/Sub messageId is required for RTDN idempotency.");
  }

  const nowMs = getNowMs();
  const nowIso = new Date(nowMs).toISOString();
  const decoded = decodeBase64JsonPayload(envelope.data);

  if (!decoded.ok) {
    const claim = await eventStore.claimEvent({
      messageId,
      kind: "malformed",
      packageName: null,
      subscriptionId: null,
      notificationType: null,
      notificationName: null,
      eventTimeMillis: null,
      tokenHash: null,
      nowMs,
      leaseDurationMs,
    });
    if (!claim.acquired) {
      return {
        messageId,
        outcome:
          claim.reason === "in_flight"
            ? "DUPLICATE_IN_FLIGHT"
            : "DUPLICATE_SKIPPED",
        applied: false,
        userId: null,
        status: null,
        entitled: null,
      };
    }

    firebaseLogger.warn("Ignored malformed RTDN payload", {
      messageId,
      errorCode: decoded.errorCode,
    });
    await eventStore.finalizeEvent(messageId, claim.claimId, {
      status: "IGNORED_MALFORMED",
      errorCode: decoded.errorCode,
      errorMessage: decoded.errorMessage,
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    return {
      messageId,
      outcome: "IGNORED_MALFORMED",
      applied: false,
      userId: null,
      status: null,
      entitled: null,
    };
  }

  const { payload } = decoded;
  const eventTimeMillis =
    typeof payload.eventTimeMillis === "string"
      ? payload.eventTimeMillis.trim() || null
      : null;

  if (payload.packageName !== config.packageName) {
    const claim = await eventStore.claimEvent({
      messageId,
      kind: payload.testNotification
        ? "testNotification"
        : payload.subscriptionNotification
          ? "subscriptionNotification"
          : "unknown",
      packageName: payload.packageName,
      subscriptionId: null,
      notificationType: null,
      notificationName: null,
      eventTimeMillis,
      tokenHash: null,
      nowMs,
      leaseDurationMs,
    });
    if (!claim.acquired) {
      return {
        messageId,
        outcome:
          claim.reason === "in_flight"
            ? "DUPLICATE_IN_FLIGHT"
            : "DUPLICATE_SKIPPED",
        applied: false,
        userId: null,
        status: null,
        entitled: null,
      };
    }

    firebaseLogger.warn("Rejected RTDN message for unexpected packageName", {
      messageId,
      expectedPackage: config.packageName,
      receivedPackage: payload.packageName,
    });
    await eventStore.finalizeEvent(messageId, claim.claimId, {
      status: "IGNORED_WRONG_PACKAGE",
      errorCode: "WRONG_PACKAGE_NAME",
      errorMessage: "RTDN packageName does not match configured Android package.",
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    return {
      messageId,
      outcome: "IGNORED_WRONG_PACKAGE",
      applied: false,
      userId: null,
      status: null,
      entitled: null,
    };
  }

  if (payload.testNotification && typeof payload.testNotification === "object") {
    const claim = await eventStore.claimEvent({
      messageId,
      kind: "testNotification",
      packageName: payload.packageName,
      subscriptionId: null,
      notificationType: null,
      notificationName: null,
      eventTimeMillis,
      tokenHash: null,
      nowMs,
      leaseDurationMs,
    });
    if (!claim.acquired) {
      return {
        messageId,
        outcome:
          claim.reason === "in_flight"
            ? "DUPLICATE_IN_FLIGHT"
            : "DUPLICATE_SKIPPED",
        applied: false,
        userId: null,
        status: null,
        entitled: null,
      };
    }

    firebaseLogger.info("Processed Google Play RTDN test notification", {
      messageId,
      packageName: payload.packageName,
    });
    await eventStore.finalizeEvent(messageId, claim.claimId, {
      status: "PROCESSED_TEST",
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    return {
      messageId,
      outcome: "PROCESSED_TEST",
      applied: false,
      userId: null,
      status: null,
      entitled: null,
    };
  }

  const subNotif = payload.subscriptionNotification;
  if (!subNotif || typeof subNotif !== "object") {
    const claim = await eventStore.claimEvent({
      messageId,
      kind: "unknown",
      packageName: payload.packageName,
      subscriptionId: null,
      notificationType: null,
      notificationName: null,
      eventTimeMillis,
      tokenHash: null,
      nowMs,
      leaseDurationMs,
    });
    if (!claim.acquired) {
      return {
        messageId,
        outcome:
          claim.reason === "in_flight"
            ? "DUPLICATE_IN_FLIGHT"
            : "DUPLICATE_SKIPPED",
        applied: false,
        userId: null,
        status: null,
        entitled: null,
      };
    }

    firebaseLogger.warn("Ignored RTDN payload without subscriptionNotification", {
      messageId,
      packageName: payload.packageName,
    });
    await eventStore.finalizeEvent(messageId, claim.claimId, {
      status: "IGNORED_MALFORMED",
      errorCode: "MISSING_SUBSCRIPTION_NOTIFICATION",
      errorMessage: "RTDN message did not contain subscriptionNotification.",
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    return {
      messageId,
      outcome: "IGNORED_MALFORMED",
      applied: false,
      userId: null,
      status: null,
      entitled: null,
    };
  }

  const rawToken =
    typeof subNotif.purchaseToken === "string" ? subNotif.purchaseToken.trim() : "";
  const subscriptionId =
    typeof subNotif.subscriptionId === "string" &&
    subNotif.subscriptionId.trim().length > 0
      ? subNotif.subscriptionId.trim()
      : null;
  const notificationType =
    typeof subNotif.notificationType === "number"
      ? subNotif.notificationType
      : null;
  const notificationName = classifyRtdnNotificationType(notificationType);

  const isTokenValid =
    rawToken.length >= config.minPurchaseTokenLength &&
    rawToken.length <= config.maxPurchaseTokenLength &&
    !TOKEN_WHITESPACE_PATTERN.test(rawToken);
  const tokenHash = isTokenValid ? hashPurchaseToken(rawToken) : null;

  const claim = await eventStore.claimEvent({
    messageId,
    kind: "subscriptionNotification",
    packageName: payload.packageName,
    subscriptionId,
    notificationType,
    notificationName,
    eventTimeMillis,
    tokenHash,
    nowMs,
    leaseDurationMs,
  });

  if (!claim.acquired) {
    firebaseLogger.info("Skipped duplicate RTDN delivery", {
      messageId,
      reason: claim.reason,
      existingStatus: claim.existingStatus,
    });
    return {
      messageId,
      outcome:
        claim.reason === "in_flight"
          ? "DUPLICATE_IN_FLIGHT"
          : "DUPLICATE_SKIPPED",
      applied: false,
      userId: null,
      status: null,
      entitled: null,
    };
  }

  if (!isTokenValid || !tokenHash) {
    firebaseLogger.warn("Ignored RTDN message with invalid purchaseToken format", {
      messageId,
      notificationName,
    });
    await eventStore.finalizeEvent(messageId, claim.claimId, {
      status: "IGNORED_MALFORMED",
      errorCode: "INVALID_PURCHASE_TOKEN",
      errorMessage: "RTDN subscriptionNotification has invalid purchaseToken.",
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    return {
      messageId,
      outcome: "IGNORED_MALFORMED",
      applied: false,
      userId: null,
      status: null,
      entitled: null,
    };
  }

  if (subscriptionId && !config.allowedProductIds.has(subscriptionId)) {
    firebaseLogger.warn("Ignored RTDN message for disallowed subscriptionId", {
      messageId,
      subscriptionId,
      notificationName,
    });
    await eventStore.finalizeEvent(messageId, claim.claimId, {
      status: "IGNORED_UNKNOWN_PRODUCT",
      errorCode: "UNKNOWN_PRODUCT",
      errorMessage: "RTDN subscriptionId is not in the server SKU allowlist.",
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    return {
      messageId,
      outcome: "IGNORED_UNKNOWN_PRODUCT",
      applied: false,
      userId: null,
      status: null,
      entitled: null,
    };
  }

  try {
    const mapping = await store.getPurchaseTokenMapping(tokenHash);
    if (!mapping?.userId) {
      firebaseLogger.warn("Received RTDN for unmapped purchase token", {
        messageId,
        tokenHash,
        notificationType,
        notificationName,
        subscriptionId,
      });
      await eventStore.finalizeEvent(messageId, claim.claimId, {
        status: "UNMAPPED_TOKEN",
        errorCode: "UNMAPPED_PURCHASE_TOKEN",
        errorMessage:
          "No ownership mapping found for tokenHash; awaiting client verify or manual reconciliation.",
        completedAt: nowIso,
        updatedAt: nowIso,
      });
      return {
        messageId,
        outcome: "UNMAPPED_TOKEN",
        applied: false,
        userId: null,
        status: null,
        entitled: null,
      };
    }

    const playPurchase = await gateway.getSubscriptionV2({
      packageName: config.packageName,
      purchaseToken: rawToken,
    });

    const verifyNowMs = getNowMs();
    const verifyIso = new Date(verifyNowMs).toISOString();

    // RTDN never trusts notificationType or payload productId alone; Play's
    // subscriptionsv2 response is mapped through the authoritative Phase 2 mapper.
    const mapped = mapSubscriptionPurchaseV2(playPurchase, {
      allowedProductIds: config.allowedProductIds,
      grantGracePeriodEntitlement: config.grantGracePeriodEntitlement,
      nowMs: verifyNowMs,
    });

    const saveResult = await store.saveVerifiedSubscription({
      userId: mapping.userId,
      packageName: config.packageName,
      purchaseToken: rawToken,
      mapped,
      verifiedAt: verifyIso,
      claimFence: {
        eventId: messageId,
        claimId: claim.claimId,
      },
    });

    if (saveResult.staleClaim) {
      firebaseLogger.warn(
        "Skipped RTDN persistence and finalization because lease claim was superseded",
        {
          messageId,
          tokenHash,
          notificationName,
        },
      );
      return {
        messageId,
        outcome: "STALE_CLAIM_IGNORED",
        applied: false,
        userId: mapping.userId,
        status: saveResult.entitlement.status,
        entitled: saveResult.entitlement.entitled,
      };
    }

    const completedAt = new Date(getNowMs()).toISOString();
    const finalized = await eventStore.finalizeEvent(messageId, claim.claimId, {
      status: "PROCESSED",
      userId: mapping.userId,
      applied: saveResult.applied,
      resultingStatus: saveResult.entitlement.status,
      entitled: saveResult.entitlement.entitled,
      completedAt,
      updatedAt: completedAt,
    });

    if (!finalized) {
      firebaseLogger.warn(
        "Skipped RTDN finalization because lease claim was superseded",
        {
          messageId,
          tokenHash,
          notificationName,
        },
      );
      return {
        messageId,
        outcome: "STALE_CLAIM_IGNORED",
        applied: false,
        userId: mapping.userId,
        status: saveResult.entitlement.status,
        entitled: saveResult.entitlement.entitled,
      };
    }

    firebaseLogger.info("Processed RTDN subscription notification", {
      messageId,
      userId: mapping.userId,
      tokenHash,
      notificationType,
      notificationName,
      applied: saveResult.applied,
      resultingStatus: saveResult.entitlement.status,
      entitled: saveResult.entitlement.entitled,
    });

    return {
      messageId,
      outcome: "PROCESSED",
      applied: saveResult.applied,
      userId: mapping.userId,
      status: saveResult.entitlement.status,
      entitled: saveResult.entitlement.entitled,
    };
  } catch (error) {
    const failedAt = new Date(getNowMs()).toISOString();
    const errorCode =
      error instanceof PlayVerificationError ? error.code : "TRANSIENT_FAILURE";
    const rawErrorMessage =
      error instanceof Error ? error.message : "Unexpected RTDN processing error.";
    const errorMessage = sanitizeErrorMessage(rawErrorMessage, rawToken);
    const maxAttempts = Math.max(
      1,
      deps.maxAttempts ?? config.maxRtdnAttempts ?? DEFAULT_MAX_RTDN_ATTEMPTS,
    );

    if (!isTransientVerificationError(error)) {
      firebaseLogger.warn("Permanent verification rejection during RTDN", {
        messageId,
        tokenHash,
        notificationName,
        errorCode,
      });
      const finalized = await eventStore.finalizeEvent(messageId, claim.claimId, {
        status: "FAILED_PERMANENT",
        errorCode,
        errorMessage,
        completedAt: failedAt,
        updatedAt: failedAt,
      });
      return {
        messageId,
        outcome: finalized ? "FAILED_PERMANENT" : "STALE_CLAIM_IGNORED",
        applied: false,
        userId: null,
        status: null,
        entitled: null,
      };
    }

    if (claim.attemptCount >= maxAttempts) {
      firebaseLogger.error("RTDN retry limit exceeded; marking FAILED_PERMANENT", {
        messageId,
        tokenHash,
        notificationName,
        attemptCount: claim.attemptCount,
        maxAttempts,
        errorCode,
      });
      const finalized = await eventStore.finalizeEvent(messageId, claim.claimId, {
        status: "FAILED_PERMANENT",
        errorCode: "MAX_RETRIES_EXCEEDED",
        errorMessage: `Exceeded ${maxAttempts} attempts (last error ${errorCode}): ${errorMessage}`,
        completedAt: failedAt,
        updatedAt: failedAt,
      });
      return {
        messageId,
        outcome: finalized ? "FAILED_PERMANENT" : "STALE_CLAIM_IGNORED",
        applied: false,
        userId: null,
        status: null,
        entitled: null,
      };
    }

    firebaseLogger.error("Transient failure processing RTDN; allowing retry", {
      messageId,
      tokenHash,
      notificationName,
      attemptCount: claim.attemptCount,
      maxAttempts,
      errorCode,
      errorMessage,
    });

    try {
      await eventStore.finalizeEvent(messageId, claim.claimId, {
        status: "FAILED",
        errorCode,
        errorMessage,
        updatedAt: failedAt,
      });
    } catch (finalizeError) {
      firebaseLogger.warn("Failed to record FAILED status on RTDN event", {
        messageId,
        error:
          finalizeError instanceof Error
            ? finalizeError.message
            : "unknown_error",
      });
    }

    throw error;
  }
}
