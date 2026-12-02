import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { androidpublisher_v3 } from "googleapis";
import { mapSubscriptionPurchaseV2 } from "../src/services/subscriptionStateMapper.js";
import { PlayVerificationError } from "../src/types/errors.js";

const ALLOWED_PRODUCTS = new Set([
  "papertrade.pro.monthly",
  "papertrade.pro.yearly",
]);

const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const FUTURE_ISO = "2026-12-31T12:00:00.000Z";
const PAST_ISO = "2026-11-01T12:00:00.000Z";

function buildPurchase(
  overrides: Partial<androidpublisher_v3.Schema$SubscriptionPurchaseV2> = {},
): androidpublisher_v3.Schema$SubscriptionPurchaseV2 {
  return {
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    latestOrderId: "GPA.1234-5678-9012-34567",
    lineItems: [
      {
        productId: "papertrade.pro.monthly",
        expiryTime: FUTURE_ISO,
        autoRenewingPlan: { autoRenewEnabled: true },
        offerDetails: { basePlanId: "monthly-base", offerId: null },
      },
    ],
    ...overrides,
  };
}

describe("mapSubscriptionPurchaseV2", () => {
  it("grants entitlement for an active unexpired subscription", () => {
    const mapped = mapSubscriptionPurchaseV2(buildPurchase(), {
      expectedProductId: "papertrade.pro.monthly",
      allowedProductIds: ALLOWED_PRODUCTS,
      grantGracePeriodEntitlement: true,
      nowMs: NOW_MS,
    });

    assert.equal(mapped.status, "ACTIVE");
    assert.equal(mapped.entitled, true);
    assert.equal(mapped.autoRenewing, true);
    assert.equal(mapped.productId, "papertrade.pro.monthly");
    assert.equal(mapped.expiryTimeMillis, Date.parse(FUTURE_ISO));
  });

  it("grants entitlement for a canceled subscription before expiry", () => {
    const mapped = mapSubscriptionPurchaseV2(
      buildPurchase({
        subscriptionState: "SUBSCRIPTION_STATE_CANCELED",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: FUTURE_ISO,
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
      {
        expectedProductId: "papertrade.pro.monthly",
        allowedProductIds: ALLOWED_PRODUCTS,
        grantGracePeriodEntitlement: true,
        nowMs: NOW_MS,
      },
    );

    assert.equal(mapped.status, "CANCELED");
    assert.equal(mapped.entitled, true);
    assert.equal(mapped.autoRenewing, false);
  });

  it("denies entitlement when canceled or expired after expiry time", () => {
    const expired = mapSubscriptionPurchaseV2(
      buildPurchase({
        subscriptionState: "SUBSCRIPTION_STATE_EXPIRED",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: PAST_ISO,
          },
        ],
      }),
      {
        expectedProductId: "papertrade.pro.monthly",
        allowedProductIds: ALLOWED_PRODUCTS,
        grantGracePeriodEntitlement: true,
        nowMs: NOW_MS,
      },
    );

    assert.equal(expired.status, "EXPIRED");
    assert.equal(expired.entitled, false);

    const canceledAfterExpiry = mapSubscriptionPurchaseV2(
      buildPurchase({
        subscriptionState: "SUBSCRIPTION_STATE_CANCELED",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: PAST_ISO,
          },
        ],
      }),
      {
        expectedProductId: "papertrade.pro.monthly",
        allowedProductIds: ALLOWED_PRODUCTS,
        grantGracePeriodEntitlement: true,
        nowMs: NOW_MS,
      },
    );

    assert.equal(canceledAfterExpiry.status, "CANCELED");
    assert.equal(canceledAfterExpiry.entitled, false);
  });

  it("respects grace period entitlement policy", () => {
    const gracePurchase = buildPurchase({
      subscriptionState: "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
    });

    const allowed = mapSubscriptionPurchaseV2(gracePurchase, {
      expectedProductId: "papertrade.pro.monthly",
      allowedProductIds: ALLOWED_PRODUCTS,
      grantGracePeriodEntitlement: true,
      nowMs: NOW_MS,
    });
    assert.equal(allowed.status, "IN_GRACE_PERIOD");
    assert.equal(allowed.entitled, true);

    const denied = mapSubscriptionPurchaseV2(gracePurchase, {
      expectedProductId: "papertrade.pro.monthly",
      allowedProductIds: ALLOWED_PRODUCTS,
      grantGracePeriodEntitlement: false,
      nowMs: NOW_MS,
    });
    assert.equal(denied.status, "IN_GRACE_PERIOD");
    assert.equal(denied.entitled, false);
  });

  it("denies entitlement for ON_HOLD, PAUSED, PENDING, and PENDING_PURCHASE_CANCELED", () => {
    const cases: Array<[string, string]> = [
      ["SUBSCRIPTION_STATE_ON_HOLD", "ON_HOLD"],
      ["SUBSCRIPTION_STATE_PAUSED", "PAUSED"],
      ["SUBSCRIPTION_STATE_PENDING", "PENDING"],
      ["SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED", "PENDING_PURCHASE_CANCELED"],
    ];

    for (const [playState, expectedStatus] of cases) {
      const mapped = mapSubscriptionPurchaseV2(
        buildPurchase({
          subscriptionState: playState,
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: playState.includes("PENDING") ? null : FUTURE_ISO,
            },
          ],
        }),
        {
          expectedProductId: "papertrade.pro.monthly",
          allowedProductIds: ALLOWED_PRODUCTS,
          grantGracePeriodEntitlement: true,
          nowMs: NOW_MS,
        },
      );

      assert.equal(mapped.status, expectedStatus);
      assert.equal(mapped.entitled, false);
    }
  });

  it("selects matching line item with furthest expiry when multiple line items exist", () => {
    const mapped = mapSubscriptionPurchaseV2(
      buildPurchase({
        lineItems: [
          {
            productId: "papertrade.pro.yearly",
            expiryTime: PAST_ISO,
          },
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-12-15T12:00:00.000Z",
          },
          {
            productId: "papertrade.pro.monthly",
            expiryTime: FUTURE_ISO,
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
      {
        expectedProductId: "papertrade.pro.monthly",
        allowedProductIds: ALLOWED_PRODUCTS,
        grantGracePeriodEntitlement: true,
        nowMs: NOW_MS,
      },
    );

    assert.equal(mapped.productId, "papertrade.pro.monthly");
    assert.equal(mapped.expiryTimeMillis, Date.parse(FUTURE_ISO));
    assert.equal(mapped.entitled, true);
  });

  it("rejects unknown products and product mismatches", () => {
    assert.throws(
      () =>
        mapSubscriptionPurchaseV2(
          buildPurchase({
            lineItems: [{ productId: "unknown.sku", expiryTime: FUTURE_ISO }],
          }),
          {
            expectedProductId: "papertrade.pro.monthly",
            allowedProductIds: ALLOWED_PRODUCTS,
            grantGracePeriodEntitlement: true,
            nowMs: NOW_MS,
          },
        ),
      (err: unknown) =>
        err instanceof PlayVerificationError && err.code === "UNKNOWN_PRODUCT",
    );

    assert.throws(
      () =>
        mapSubscriptionPurchaseV2(
          buildPurchase({
            lineItems: [
              { productId: "papertrade.pro.yearly", expiryTime: FUTURE_ISO },
            ],
          }),
          {
            expectedProductId: "papertrade.pro.monthly",
            allowedProductIds: ALLOWED_PRODUCTS,
            grantGracePeriodEntitlement: true,
            nowMs: NOW_MS,
          },
        ),
      (err: unknown) =>
        err instanceof PlayVerificationError && err.code === "PRODUCT_MISMATCH",
    );
  });

  it("prefers active non-deferred line item over deferred replacement and preserves basePlanId", () => {
    const mappedWithoutExpected = mapSubscriptionPurchaseV2(
      buildPurchase({
        lineItems: [
          {
            productId: "papertrade.pro.yearly",
            expiryTime: "2027-12-15T12:00:00.000Z",
            offerDetails: { basePlanId: "yearly-base", offerId: "promo-1" },
            deferredItemReplacement: { productId: "papertrade.pro.monthly" },
          },
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-12-15T12:00:00.000Z",
            autoRenewingPlan: { autoRenewEnabled: true },
            offerDetails: { basePlanId: "monthly-base", offerId: null },
          },
        ],
      }),
      {
        allowedProductIds: ALLOWED_PRODUCTS,
        grantGracePeriodEntitlement: true,
        nowMs: NOW_MS,
      },
    );

    assert.equal(mappedWithoutExpected.productId, "papertrade.pro.monthly");
    assert.equal(mappedWithoutExpected.basePlanId, "monthly-base");
    assert.equal(
      mappedWithoutExpected.expiryTimeMillis,
      Date.parse("2026-12-15T12:00:00.000Z"),
    );

    const mappedSameProduct = mapSubscriptionPurchaseV2(
      buildPurchase({
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2027-12-15T12:00:00.000Z",
            offerDetails: { basePlanId: "monthly-v2" },
            deferredItemReplacement: { productId: "papertrade.pro.monthly" },
          },
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-12-15T12:00:00.000Z",
            autoRenewingPlan: { autoRenewEnabled: true },
            offerDetails: { basePlanId: "monthly-v1" },
          },
        ],
      }),
      {
        expectedProductId: "papertrade.pro.monthly",
        allowedProductIds: ALLOWED_PRODUCTS,
        grantGracePeriodEntitlement: true,
        nowMs: NOW_MS,
      },
    );

    assert.equal(mappedSameProduct.basePlanId, "monthly-v1");
    assert.equal(
      mappedSameProduct.expiryTimeMillis,
      Date.parse("2026-12-15T12:00:00.000Z"),
    );
  });
});
