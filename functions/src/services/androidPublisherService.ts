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

export interface AndroidPublisherGatewayOptions {
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

const DEFAULT_PLAY_API_TIMEOUT_MS = 10_000;
const DEFAULT_PLAY_API_MAX_RETRIES = 2;
const DEFAULT_PLAY_API_BASE_DELAY_MS = 250;
const DEFAULT_PLAY_API_MAX_DELAY_MS = 2_000;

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
  if (error instanceof PlayVerificationError) {
    return error.upstreamCode ?? error.code;
  }
  const status = extractHttpStatus(error);
  if (status !== undefined) {
    return `HTTP_${status}`;
  }
  if (error && typeof error === "object") {
    const candidate = error as {
      code?: unknown;
      name?: unknown;
      error?: { code?: unknown };
    };
    if (typeof candidate.code === "string" && candidate.code.length > 0) {
      return candidate.code;
    }
    if (
      typeof candidate.error?.code === "string" &&
      candidate.error.code.length > 0
    ) {
      return candidate.error.code;
    }
    if (candidate.name === "AbortError") {
      return "REQUEST_TIMEOUT";
    }
  }
  return "UNKNOWN_ERROR";
}

interface ClassifiedPlayError {
  readonly retryableInProcess: boolean;
  readonly verificationCode:
    | "PURCHASE_NOT_FOUND"
    | "INVALID_PLAY_REQUEST"
    | "PLAY_API_AUTH_ERROR"
    | "PLAY_API_UNAVAILABLE";
  readonly message: string;
  readonly upstreamCode: string;
}

function classifyPlayApiError(error: unknown): ClassifiedPlayError {
  const status = extractHttpStatus(error);
  const upstreamCode = extractErrorCode(error);

  if (status === 404 || status === 410) {
    return {
      retryableInProcess: false,
      verificationCode: "PURCHASE_NOT_FOUND",
      message: "Google Play purchase token could not be found or is invalid.",
      upstreamCode,
    };
  }

  if (status === 401 || status === 403) {
    return {
      retryableInProcess: false,
      verificationCode: "PLAY_API_AUTH_ERROR",
      message: "Google Play verification authorization failed.",
      upstreamCode,
    };
  }

  if (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  ) {
    return {
      retryableInProcess: false,
      verificationCode: "INVALID_PLAY_REQUEST",
      message: "Google Play rejected the subscription request.",
      upstreamCode,
    };
  }

  return {
    retryableInProcess: true,
    verificationCode: "PLAY_API_UNAVAILABLE",
    message: "Google Play verification service is currently unavailable.",
    upstreamCode,
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeBackoffDelayMs(
  retryAttempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  randomFn: () => number,
): number {
  const exponential = Math.min(
    maxDelayMs,
    baseDelayMs * Math.pow(2, retryAttempt),
  );
  const jitter = 0.5 + 0.5 * Math.min(1, Math.max(0, randomFn()));
  return Math.round(exponential * jitter);
}

async function executeWithTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          const timeoutError = new Error(
            `Google Play API request timed out after ${timeoutMs}ms.`,
          ) as Error & { code: string };
          timeoutError.code = "REQUEST_TIMEOUT";
          reject(timeoutError);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class GoogleAndroidPublisherGateway implements AndroidPublisherGateway {
  private client: androidpublisher_v3.Androidpublisher | null;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(
    client?: androidpublisher_v3.Androidpublisher,
    options: AndroidPublisherGatewayOptions = {},
  ) {
    this.client = client ?? null;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_PLAY_API_TIMEOUT_MS);
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_PLAY_API_MAX_RETRIES);
    this.baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_PLAY_API_BASE_DELAY_MS);
    this.maxDelayMs = Math.max(
      this.baseDelayMs,
      options.maxDelayMs ?? DEFAULT_PLAY_API_MAX_DELAY_MS,
    );
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
  }

  private getClient(): androidpublisher_v3.Androidpublisher {
    if (!this.client) {
      this.client = createAndroidPublisherClient();
    }
    return this.client;
  }

  private async executeWithRetry<T>(
    operationName: "subscriptionsv2.get" | "subscriptions.acknowledge",
    packageName: string,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await executeWithTimeout(operation, this.timeoutMs);
      } catch (error) {
        if (error instanceof PlayVerificationError) {
          throw error;
        }

        const classified = classifyPlayApiError(error);
        if (!classified.retryableInProcess) {
          if (classified.verificationCode === "PLAY_API_AUTH_ERROR") {
            logger.error(`Google Play ${operationName} authorization failed`, {
              packageName,
              errorCode: classified.upstreamCode,
            });
          } else {
            logger.warn(`Google Play ${operationName} rejected permanently`, {
              packageName,
              errorCode: classified.upstreamCode,
              domainCode: classified.verificationCode,
            });
          }

          throw new PlayVerificationError(
            classified.verificationCode,
            classified.message,
            classified.upstreamCode,
          );
        }

        if (attempt < this.maxRetries) {
          const delayMs = computeBackoffDelayMs(
            attempt,
            this.baseDelayMs,
            this.maxDelayMs,
            this.random,
          );
          logger.warn(`Retrying Google Play ${operationName} after transient error`, {
            packageName,
            attempt: attempt + 1,
            maxRetries: this.maxRetries,
            delayMs,
            errorCode: classified.upstreamCode,
          });
          if (delayMs > 0) {
            await this.sleep(delayMs);
          }
          continue;
        }

        logger.error(`Google Play ${operationName} failed`, {
          packageName,
          attempts: attempt + 1,
          errorCode: classified.upstreamCode,
        });

        throw new PlayVerificationError(
          classified.verificationCode,
          classified.message,
          classified.upstreamCode,
        );
      }
    }

    throw new PlayVerificationError(
      "PLAY_API_UNAVAILABLE",
      "Google Play verification service is currently unavailable.",
    );
  }

  async getSubscriptionV2(params: {
    packageName: string;
    purchaseToken: string;
  }): Promise<androidpublisher_v3.Schema$SubscriptionPurchaseV2> {
    return this.executeWithRetry(
      "subscriptionsv2.get",
      params.packageName,
      async (signal) => {
        const response = await this.getClient().purchases.subscriptionsv2.get(
          {
            packageName: params.packageName,
            token: params.purchaseToken,
          },
          {
            timeout: this.timeoutMs,
            retry: false,
            signal,
          },
        );

        if (!response.data) {
          throw new PlayVerificationError(
            "INVALID_PLAY_RESPONSE",
            "Google Play returned an empty subscription response.",
          );
        }

        return response.data;
      },
    );
  }

  async acknowledgeSubscription(params: {
    packageName: string;
    subscriptionId: string;
    purchaseToken: string;
  }): Promise<void> {
    await this.executeWithRetry(
      "subscriptions.acknowledge",
      params.packageName,
      async (signal) => {
        await this.getClient().purchases.subscriptions.acknowledge(
          {
            packageName: params.packageName,
            subscriptionId: params.subscriptionId,
            token: params.purchaseToken,
            requestBody: {},
          },
          {
            timeout: this.timeoutMs,
            retry: false,
            signal,
          },
        );
      },
    );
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
