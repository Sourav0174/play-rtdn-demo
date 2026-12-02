export type PlaySubscriptionState =
  | "SUBSCRIPTION_STATE_ACTIVE"
  | "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"
  | "SUBSCRIPTION_STATE_CANCELED"
  | "SUBSCRIPTION_STATE_ON_HOLD"
  | "SUBSCRIPTION_STATE_PAUSED"
  | "SUBSCRIPTION_STATE_EXPIRED"
  | "SUBSCRIPTION_STATE_PENDING"
  | "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED"
  | "SUBSCRIPTION_STATE_UNSPECIFIED";

export type SubscriptionStatus =
  | "ACTIVE"
  | "IN_GRACE_PERIOD"
  | "CANCELED"
  | "ON_HOLD"
  | "PAUSED"
  | "EXPIRED"
  | "PENDING"
  | "PENDING_PURCHASE_CANCELED"
  | "UNVERIFIED";

export type AcknowledgementOutcome =
  | "ACKNOWLEDGED"
  | "PENDING"
  | "ACKNOWLEDGEMENT_FAILED"
  | "NOT_REQUIRED";

export interface AcknowledgementResult {
  state: AcknowledgementOutcome;
  errorCode?: string;
  errorMessage?: string;
}

export interface PurchaseVerificationRequest {
  productId?: string;
  purchaseToken: string;
}

export interface VerifyPurchaseResponse {
  action: "verify" | "restore";
  applied: boolean;
  userId: string;
  packageName: string;
  productId: string;
  status: SubscriptionStatus;
  entitled: boolean;
  autoRenewing: boolean;
  expiryTimeMillis: number | null;
  acknowledgement: AcknowledgementResult;
  verifiedAt: string;
}

export interface MappedSubscriptionState {
  productId: string;
  basePlanId: string | null;
  offerId: string | null;
  status: SubscriptionStatus;
  playSubscriptionState: string;
  entitled: boolean;
  autoRenewing: boolean;
  startTimeMillis: number | null;
  expiryTimeMillis: number | null;
  acknowledgementState: string;
  latestOrderId: string | null;
  linkedPurchaseToken: string | null;
  isTestPurchase: boolean;
}

export interface SubscriptionEntitlementDoc {
  userId: string;
  packageName: string;
  productId: string;
  basePlanId: string | null;
  offerId: string | null;
  status: SubscriptionStatus;
  playSubscriptionState: string;
  entitled: boolean;
  autoRenewing: boolean;
  startTimeMillis: number | null;
  expiryTimeMillis: number | null;
  acknowledgementState: string;
  acknowledgementResult: AcknowledgementOutcome;
  latestOrderId: string | null;
  tokenHash: string;
  linkedTokenHash: string | null;
  isTestPurchase: boolean;
  verifiedAt: string;
  updatedAt: string;
}

export interface PurchaseTokenMappingDoc {
  tokenHash: string;
  userId: string;
  packageName: string;
  productId: string;
  latestOrderId: string | null;
  linkedTokenHash: string | null;
  supersededByTokenHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubscriptionNotification {
  version: string;
  notificationType: number;
  purchaseToken: string;
  subscriptionId?: string;
}

export interface TestNotification {
  version: string;
}

export interface PlayRtdnMessage {
  version?: string;
  packageName: string;
  eventTimeMillis?: string;
  subscriptionNotification?: SubscriptionNotification;
  testNotification?: TestNotification;
}

export type RtdnNotificationName =
  | "SUBSCRIPTION_RECOVERED"
  | "SUBSCRIPTION_RENEWED"
  | "SUBSCRIPTION_CANCELED"
  | "SUBSCRIPTION_PURCHASED"
  | "SUBSCRIPTION_ON_HOLD"
  | "SUBSCRIPTION_IN_GRACE_PERIOD"
  | "SUBSCRIPTION_RESTARTED"
  | "SUBSCRIPTION_PRICE_CHANGE_CONFIRMED"
  | "SUBSCRIPTION_DEFERRED"
  | "SUBSCRIPTION_PAUSED"
  | "SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED"
  | "SUBSCRIPTION_REVOKED"
  | "SUBSCRIPTION_EXPIRED"
  | "SUBSCRIPTION_PENDING_PURCHASE_CANCELED"
  | "UNKNOWN";

export type RtdnEventStatus =
  | "PROCESSING"
  | "PROCESSED"
  | "PROCESSED_TEST"
  | "UNMAPPED_TOKEN"
  | "IGNORED_WRONG_PACKAGE"
  | "IGNORED_MALFORMED"
  | "IGNORED_UNKNOWN_PRODUCT"
  | "FAILED_PERMANENT"
  | "FAILED";

export interface RtdnEventDoc {
  source: "pubsub_rtdn";
  messageId: string;
  status: RtdnEventStatus;
  kind: "subscriptionNotification" | "testNotification" | "malformed" | "unknown";
  packageName: string | null;
  subscriptionId: string | null;
  notificationType: number | null;
  notificationName: RtdnNotificationName | null;
  eventTimeMillis: string | null;
  tokenHash: string | null;
  userId: string | null;
  applied: boolean;
  resultingStatus: SubscriptionStatus | null;
  entitled: boolean | null;
  errorCode: string | null;
  errorMessage: string | null;
  attemptCount: number;
  activeClaimId: string | null;
  leaseExpiresAtMs: number | null;
  receivedAt: string;
  updatedAt: string;
  completedAt: string | null;
}
