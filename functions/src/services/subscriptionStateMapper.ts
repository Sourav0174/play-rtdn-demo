import { androidpublisher_v3 } from "googleapis";
import { PlayVerificationError } from "../types/errors.js";
import {
  MappedSubscriptionState,
  SubscriptionStatus,
} from "../types/subscription.js";

export interface SubscriptionMappingOptions {
  readonly expectedProductId?: string;
  readonly allowedProductIds: ReadonlySet<string>;
  readonly grantGracePeriodEntitlement: boolean;
  readonly nowMs?: number;
}

interface ParsedLineItem {
  readonly productId: string;
  readonly basePlanId: string | null;
  readonly offerId: string | null;
  readonly expiryTimeMillis: number | null;
  readonly autoRenewing: boolean;
  readonly hasDeferredReplacement: boolean;
}

const STATE_MAP: Record<string, SubscriptionStatus> = {
  SUBSCRIPTION_STATE_ACTIVE: "ACTIVE",
  SUBSCRIPTION_STATE_IN_GRACE_PERIOD: "IN_GRACE_PERIOD",
  SUBSCRIPTION_STATE_CANCELED: "CANCELED",
  SUBSCRIPTION_STATE_ON_HOLD: "ON_HOLD",
  SUBSCRIPTION_STATE_PAUSED: "PAUSED",
  SUBSCRIPTION_STATE_EXPIRED: "EXPIRED",
  SUBSCRIPTION_STATE_PENDING: "PENDING",
  SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED: "PENDING_PURCHASE_CANCELED",
};

function parseTimestampMillis(raw: string | null | undefined): number | null {
  if (!raw) {
    return null;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseLineItems(
  rawItems: androidpublisher_v3.Schema$SubscriptionPurchaseLineItem[] | undefined,
): ParsedLineItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return [];
  }

  const parsed: ParsedLineItem[] = [];
  for (const item of rawItems) {
    const productId = typeof item.productId === "string" ? item.productId.trim() : "";
    if (!productId) {
      continue;
    }

    parsed.push({
      productId,
      basePlanId: item.offerDetails?.basePlanId?.trim() || null,
      offerId: item.offerDetails?.offerId?.trim() || null,
      expiryTimeMillis: parseTimestampMillis(item.expiryTime),
      autoRenewing: item.autoRenewingPlan?.autoRenewEnabled === true,
      hasDeferredReplacement:
        item.deferredItemReplacement !== undefined &&
        item.deferredItemReplacement !== null,
    });
  }

  return parsed;
}

function pickFurthestExpiry(items: ParsedLineItem[]): ParsedLineItem {
  return items.reduce((best, current) => {
    const bestExpiry = best.expiryTimeMillis ?? -1;
    const currentExpiry = current.expiryTimeMillis ?? -1;
    return currentExpiry > bestExpiry ? current : best;
  });
}

/**
 * Selects the authoritative line item from Google Play's `lineItems` array.
 * Filters by `allowedProductIds` (and `expectedProductId` when provided), then
 * prefers currently applicable non-deferred items over deferred replacements.
 */
function selectAuthoritativeLineItem(
  items: ParsedLineItem[],
  allowedProductIds: ReadonlySet<string>,
  nowMs: number,
  expectedProductId?: string,
): ParsedLineItem {
  if (items.length === 0) {
    throw new PlayVerificationError(
      "INVALID_PLAY_RESPONSE",
      "Google Play subscription response contained no valid line items.",
    );
  }

  const allowedItems = items.filter((item) => allowedProductIds.has(item.productId));
  if (allowedItems.length === 0) {
    throw new PlayVerificationError(
      "UNKNOWN_PRODUCT",
      "Returned Google Play product is not in the server SKU allowlist.",
    );
  }

  let candidates = allowedItems;
  if (expectedProductId) {
    const matching = allowedItems.filter(
      (item) => item.productId === expectedProductId,
    );
    if (matching.length === 0) {
      throw new PlayVerificationError(
        "PRODUCT_MISMATCH",
        "Purchase token does not match the requested subscription product.",
      );
    }
    candidates = matching;
  }

  const nonDeferred = candidates.filter((item) => !item.hasDeferredReplacement);
  if (nonDeferred.length > 0) {
    const activeNonDeferred = nonDeferred.filter(
      (item) => item.expiryTimeMillis !== null && item.expiryTimeMillis > nowMs,
    );
    if (activeNonDeferred.length > 0) {
      return pickFurthestExpiry(activeNonDeferred);
    }
    return pickFurthestExpiry(nonDeferred);
  }

  return pickFurthestExpiry(candidates);
}

function resolveEntitlement(
  status: SubscriptionStatus,
  expiryTimeMillis: number | null,
  nowMs: number,
  grantGracePeriodEntitlement: boolean,
): boolean {
  const isUnexpired = expiryTimeMillis !== null && expiryTimeMillis > nowMs;

  switch (status) {
    case "ACTIVE":
    case "CANCELED":
      return isUnexpired;
    case "IN_GRACE_PERIOD":
      return grantGracePeriodEntitlement && isUnexpired;
    case "ON_HOLD":
    case "PAUSED":
    case "EXPIRED":
    case "PENDING":
    case "PENDING_PURCHASE_CANCELED":
    case "UNVERIFIED":
      return false;
  }
}

export function mapSubscriptionPurchaseV2(
  purchase: androidpublisher_v3.Schema$SubscriptionPurchaseV2,
  options: SubscriptionMappingOptions,
): MappedSubscriptionState {
  const rawState = purchase.subscriptionState?.trim() || "";
  const status = STATE_MAP[rawState];

  if (!status) {
    throw new PlayVerificationError(
      "INVALID_PLAY_RESPONSE",
      `Unsupported Google Play subscriptionState: ${rawState || "MISSING"}.`,
    );
  }

  const nowMs = options.nowMs ?? Date.now();
  const parsedItems = parseLineItems(purchase.lineItems);
  const selectedItem = selectAuthoritativeLineItem(
    parsedItems,
    options.allowedProductIds,
    nowMs,
    options.expectedProductId,
  );

  const entitled = resolveEntitlement(
    status,
    selectedItem.expiryTimeMillis,
    nowMs,
    options.grantGracePeriodEntitlement,
  );

  const rawLinkedToken =
    typeof purchase.linkedPurchaseToken === "string"
      ? purchase.linkedPurchaseToken.trim()
      : "";

  return {
    productId: selectedItem.productId,
    basePlanId: selectedItem.basePlanId,
    offerId: selectedItem.offerId,
    status,
    playSubscriptionState: rawState,
    entitled,
    autoRenewing: status === "CANCELED" ? false : selectedItem.autoRenewing,
    startTimeMillis: parseTimestampMillis(purchase.startTime),
    expiryTimeMillis: selectedItem.expiryTimeMillis,
    acknowledgementState:
      purchase.acknowledgementState?.trim() || "ACKNOWLEDGEMENT_STATE_UNSPECIFIED",
    latestOrderId: purchase.latestOrderId?.trim() || null,
    linkedPurchaseToken: rawLinkedToken.length > 0 ? rawLinkedToken : null,
    isTestPurchase: purchase.testPurchase !== undefined && purchase.testPurchase !== null,
  };
}
