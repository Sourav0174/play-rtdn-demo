import { CallableRequest } from "firebase-functions/v2/https";
import { logger as firebaseLogger } from "firebase-functions/v2";
import { PlayConfig, playConfig } from "../config/playConfig.js";
import { PlayVerificationError } from "../types/errors.js";
import {
  AcknowledgementResult,
  PurchaseVerificationRequest,
  VerifyPurchaseResponse,
} from "../types/subscription.js";
import {
  acknowledgeSubscriptionIfNeeded,
  AndroidPublisherGateway,
  GoogleAndroidPublisherGateway,
} from "./androidPublisherService.js";
import { db } from "./firebaseAdmin.js";
import { mapSubscriptionPurchaseV2 } from "./subscriptionStateMapper.js";
import {
  FirestoreSubscriptionStore,
  SubscriptionEntitlementStore,
} from "./subscriptionStore.js";

export interface VerificationServiceDeps {
  readonly config?: PlayConfig;
  readonly gateway?: AndroidPublisherGateway;
  readonly store?: SubscriptionEntitlementStore;
  readonly nowMs?: () => number;
}

const TOKEN_WHITESPACE_PATTERN = /\s/;

export function validateAuthenticatedPurchaseRequest(
  action: "verify" | "restore",
  request: CallableRequest<unknown>,
  config: PlayConfig = playConfig,
): { userId: string; payload: PurchaseVerificationRequest } {
  const userId = request.auth?.uid;
  if (!userId) {
    throw new PlayVerificationError(
      "UNAUTHENTICATED",
      "Authentication is required to verify a subscription.",
    );
  }

  const raw = request.data as Partial<PurchaseVerificationRequest> | undefined;
  if (!raw || typeof raw !== "object") {
    throw new PlayVerificationError(
      "INVALID_INPUT",
      "Request payload must be an object.",
    );
  }

  let productId: string | undefined;
  const hasProductId = raw.productId !== undefined && raw.productId !== null;
  if (hasProductId) {
    if (typeof raw.productId !== "string" || raw.productId.trim().length === 0) {
      throw new PlayVerificationError(
        "INVALID_INPUT",
        "productId must be a non-empty string when provided.",
      );
    }
    productId = raw.productId.trim();
    if (!config.allowedProductIds.has(productId)) {
      throw new PlayVerificationError(
        "UNKNOWN_PRODUCT",
        `Unsupported subscription productId: ${productId}.`,
      );
    }
  } else if (action === "verify") {
    throw new PlayVerificationError("INVALID_INPUT", "productId is required.");
  }

  const purchaseToken =
    typeof raw.purchaseToken === "string" ? raw.purchaseToken.trim() : "";

  if (
    purchaseToken.length < config.minPurchaseTokenLength ||
    purchaseToken.length > config.maxPurchaseTokenLength ||
    TOKEN_WHITESPACE_PATTERN.test(purchaseToken)
  ) {
    throw new PlayVerificationError(
      "INVALID_INPUT",
      "purchaseToken format or length is invalid.",
    );
  }

  return {
    userId,
    payload: { productId, purchaseToken },
  };
}

export async function verifySubscriptionPurchase(
  action: "verify" | "restore",
  request: CallableRequest<unknown>,
  deps: VerificationServiceDeps = {},
): Promise<VerifyPurchaseResponse> {
  const config = deps.config ?? playConfig;
  const gateway = deps.gateway ?? new GoogleAndroidPublisherGateway();
  const store = deps.store ?? new FirestoreSubscriptionStore(db);
  const getNowMs = deps.nowMs ?? (() => Date.now());

  try {
    const { userId, payload } = validateAuthenticatedPurchaseRequest(
      action,
      request,
      config,
    );

    const playPurchase = await gateway.getSubscriptionV2({
      packageName: config.packageName,
      purchaseToken: payload.purchaseToken,
    });

    const nowMs = getNowMs();
    const verifiedAt = new Date(nowMs).toISOString();

    const mapped = mapSubscriptionPurchaseV2(playPurchase, {
      expectedProductId: payload.productId,
      allowedProductIds: config.allowedProductIds,
      grantGracePeriodEntitlement: config.grantGracePeriodEntitlement,
      nowMs,
    });

    // Claim token ownership and persist entitlement transactionally before
    // attempting Play acknowledgement so an unauthorized or stale call cannot act.
    const saveResult = await store.saveVerifiedSubscription({
      userId,
      packageName: config.packageName,
      purchaseToken: payload.purchaseToken,
      mapped,
      verifiedAt,
    });

    if (!saveResult.applied) {
      const preserved = saveResult.entitlement;
      firebaseLogger.info(`Skipped stale subscription ${action} overwrite`, {
        userId,
        packageName: config.packageName,
        preservedProductId: preserved.productId,
        preservedStatus: preserved.status,
      });

      return {
        action,
        applied: false,
        userId,
        packageName: preserved.packageName,
        productId: preserved.productId,
        status: preserved.status,
        entitled: preserved.entitled,
        autoRenewing: preserved.autoRenewing,
        expiryTimeMillis: preserved.expiryTimeMillis,
        acknowledgement: { state: preserved.acknowledgementResult },
        verifiedAt: preserved.verifiedAt,
      };
    }

    const acknowledgement: AcknowledgementResult =
      await acknowledgeSubscriptionIfNeeded(gateway, {
        packageName: config.packageName,
        subscriptionId: saveResult.entitlement.productId,
        purchaseToken: payload.purchaseToken,
        acknowledgementState: saveResult.entitlement.acknowledgementState,
        entitled: saveResult.entitlement.entitled,
      });

    if (
      saveResult.entitlement.acknowledgementState !==
        "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" &&
      acknowledgement.state !== "NOT_REQUIRED"
    ) {
      try {
        const updated = await store.updateAcknowledgementResult(
          userId,
          saveResult.tokenHash,
          acknowledgement,
          new Date(getNowMs()).toISOString(),
        );
        if (!updated) {
          firebaseLogger.warn(
            "Skipped acknowledgement metadata update because subscription token changed",
            {
              userId,
              productId: saveResult.entitlement.productId,
              acknowledgementState: acknowledgement.state,
            },
          );
        }
      } catch (updateError) {
        firebaseLogger.warn("Failed to persist acknowledgement outcome", {
          userId,
          productId: saveResult.entitlement.productId,
          acknowledgementState: acknowledgement.state,
          error:
            updateError instanceof Error ? updateError.message : "unknown_error",
        });
      }
    }

    firebaseLogger.info(`Completed subscription ${action}`, {
      userId,
      packageName: config.packageName,
      productId: saveResult.entitlement.productId,
      status: saveResult.entitlement.status,
      entitled: saveResult.entitlement.entitled,
      acknowledgementState: acknowledgement.state,
    });

    return {
      action,
      applied: true,
      userId,
      packageName: config.packageName,
      productId: saveResult.entitlement.productId,
      status: saveResult.entitlement.status,
      entitled: saveResult.entitlement.entitled,
      autoRenewing: saveResult.entitlement.autoRenewing,
      expiryTimeMillis: saveResult.entitlement.expiryTimeMillis,
      acknowledgement,
      verifiedAt,
    };
  } catch (error) {
    if (error instanceof PlayVerificationError) {
      throw error.toHttpsError();
    }
    firebaseLogger.error(`Unexpected failure during subscription ${action}`, {
      error: error instanceof Error ? error.message : "unknown_error",
    });
    throw new PlayVerificationError(
      "PLAY_API_UNAVAILABLE",
      "Unable to complete subscription verification.",
    ).toHttpsError();
  }
}
