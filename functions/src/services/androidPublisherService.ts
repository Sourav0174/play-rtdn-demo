import { androidpublisher_v3, google } from "googleapis";
import { logger } from "firebase-functions/v2";
import { PlayVerificationError } from "../types/errors.js";
import { AcknowledgementResult } from "../types/subscription.js";

export interface AndroidPublisherGateway {
  getSubscriptionV2(params: {
    packageName: string;
    purchaseToken: string;
  }): Promise<androidpublisher_v3.Schema$SubscriptionPurchaseV2>;

  acknowledgeSubscription(params: {
    packageName: string;
    subscriptionId: string;
    purchaseToken: string;
  }): Promise<void>;
}

/**
 * Creates a Google Play Android Publisher v3 client using Application Default
 * Credentials (ADC).
 */
export function createAndroidPublisherClient(): androidpublisher_v3.Androidpublisher {
  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/androidpublisher"],
  });

  return google.androidpublisher({
    version: "v3",
    auth,
  });
}

function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const candidate = error as {
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  };

  if (typeof candidate.response?.status === "number") {
    return candidate.response.status;
  }
  if (typeof candidate.status === "number") {
    return candidate.status;
  }
  if (typeof candidate.code === "number") {
    return candidate.code;
  }
  return undefined;
}

function extractErrorCode(error: unknown): string {
  const status = extractHttpStatus(error);
  if (status !== undefined) {
    return `HTTP_${status}`;
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "UNKNOWN_ERROR";
}

export class GoogleAndroidPublisherGateway implements AndroidPublisherGateway {
  private client: androidpublisher_v3.Androidpublisher | null;

  constructor(client?: androidpublisher_v3.Androidpublisher) {
    this.client = client ?? null;
  }

  private getClient(): androidpublisher_v3.Androidpublisher {
    if (!this.client) {
      this.client = createAndroidPublisherClient();
    }
    return this.client;
  }

  async getSubscriptionV2(params: {
    packageName: string;
    purchaseToken: string;
  }): Promise<androidpublisher_v3.Schema$SubscriptionPurchaseV2> {
    try {
      const response = await this.getClient().purchases.subscriptionsv2.get({
        packageName: params.packageName,
        token: params.purchaseToken,
      });

      if (!response.data) {
        throw new PlayVerificationError(
          "INVALID_PLAY_RESPONSE",
          "Google Play returned an empty subscription response.",
        );
      }

      return response.data;
    } catch (error) {
      if (error instanceof PlayVerificationError) {
        throw error;
      }

      const status = extractHttpStatus(error);
      if (status === 404 || status === 400 || status === 410) {
        throw new PlayVerificationError(
          "PURCHASE_NOT_FOUND",
          "Google Play purchase token could not be found or is invalid.",
        );
      }

      logger.error("Google Play subscriptionsv2.get failed", {
        packageName: params.packageName,
        errorCode: extractErrorCode(error),
      });

      throw new PlayVerificationError(
        "PLAY_API_UNAVAILABLE",
        "Google Play verification service is currently unavailable.",
      );
    }
  }

  async acknowledgeSubscription(params: {
    packageName: string;
    subscriptionId: string;
    purchaseToken: string;
  }): Promise<void> {
    await this.getClient().purchases.subscriptions.acknowledge({
      packageName: params.packageName,
      subscriptionId: params.subscriptionId,
      token: params.purchaseToken,
      requestBody: {},
    });
  }
}

/**
 * Acknowledges an entitled subscription when Google Play still marks it
 * unacknowledged. Failures are surfaced explicitly and never invalidate an
 * already-verified entitlement.
 */
export async function acknowledgeSubscriptionIfNeeded(
  gateway: AndroidPublisherGateway,
  params: {
    packageName: string;
    subscriptionId: string;
    purchaseToken: string;
    acknowledgementState: string;
    entitled: boolean;
  },
): Promise<AcknowledgementResult> {
  if (params.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED") {
    return { state: "ACKNOWLEDGED" };
  }

  if (!params.entitled) {
    return { state: "NOT_REQUIRED" };
  }

  try {
    await gateway.acknowledgeSubscription({
      packageName: params.packageName,
      subscriptionId: params.subscriptionId,
      purchaseToken: params.purchaseToken,
    });
    return { state: "ACKNOWLEDGED" };
  } catch (error) {
    const errorCode = extractErrorCode(error);
    logger.warn("Google Play subscription acknowledgement failed", {
      packageName: params.packageName,
      subscriptionId: params.subscriptionId,
      errorCode,
    });
    return {
      state: "ACKNOWLEDGEMENT_FAILED",
      errorCode,
      errorMessage:
        "Subscription is verified, but Google Play acknowledgement failed and must be retried.",
    };
  }
}
