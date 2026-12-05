import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CallableRequest, HttpsError } from "firebase-functions/v2/https";
import { androidpublisher_v3 } from "googleapis";
import { restorePlaySubscription } from "../src/handlers/restoreSubscriptionHandler.js";
import { verifyPlayPurchase } from "../src/handlers/verifyPurchaseHandler.js";
import { PlayConfig } from "../src/config/playConfig.js";
import {
  AndroidPublisherGateway,
  GoogleAndroidPublisherGateway,
} from "../src/services/androidPublisherService.js";
import { verifySubscriptionPurchase } from "../src/services/subscriptionRequestService.js";
import {
  FirestoreSubscriptionStore,
  hashPurchaseToken,
  PURCHASE_TOKEN_MAPPINGS_COLLECTION,
  SUBSCRIPTIONS_COLLECTION,
} from "../src/services/subscriptionStore.js";
import { InMemoryTransactionalFirestore } from "./helpers/mockFirestore.js";

const TEST_CONFIG: PlayConfig = {
  packageName: "com.sourav.playrtdndemo",
  allowedProductIds: new Set([
    "papertrade.pro.monthly",
    "papertrade.pro.yearly",
  ]),
  rtdnTopic: "play-rtdn-notifications",
  region: "us-central1",
  grantGracePeriodEntitlement: true,
  minPurchaseTokenLength: 10,
  maxPurchaseTokenLength: 2048,
};

const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const FUTURE_ISO = "2026-12-31T12:00:00.000Z";
const SAMPLE_TOKEN = "mock_play_purchase_token_1234567890";

function makeCallableRequest(
  uid: string | undefined,
  data: unknown,
): CallableRequest<unknown> {
  return {
    auth: uid ? { uid, token: {} as never } : undefined,
    data,
    rawRequest: {} as never,
    acceptsStreaming: false,
  } as CallableRequest<unknown>;
}

function makeGateway(
  overrides: Partial<AndroidPublisherGateway> = {},
): AndroidPublisherGateway {
  return {
    getSubscriptionV2:
      overrides.getSubscriptionV2 ??
      (async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        latestOrderId: "GPA.1111-2222-3333-44444",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: FUTURE_ISO,
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      })),
    acknowledgeSubscription:
      overrides.acknowledgeSubscription ?? (async () => undefined),
  };
}

describe("verifySubscriptionPurchase", () => {
  it("configures 90s timeoutSeconds on verifyPlayPurchase and restorePlaySubscription callables", () => {
    const verifyEndpoint = (
      verifyPlayPurchase as unknown as {
        __endpoint?: { timeoutSeconds?: number };
      }
    ).__endpoint;
    const restoreEndpoint = (
      restorePlaySubscription as unknown as {
        __endpoint?: { timeoutSeconds?: number };
      }
    ).__endpoint;

    assert.equal(verifyEndpoint?.timeoutSeconds, 90);
    assert.equal(restoreEndpoint?.timeoutSeconds, 90);
  });

  it("verifies an active unacknowledged subscription, acknowledges it, and persists Firestore state", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    let acknowledgeCalled = false;

    const gateway = makeGateway({
      getSubscriptionV2: async ({ packageName, purchaseToken }) => {
        assert.equal(packageName, TEST_CONFIG.packageName);
        assert.equal(purchaseToken, SAMPLE_TOKEN);
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
          latestOrderId: "GPA.9999-0000-1111-22222",
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: FUTURE_ISO,
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
      acknowledgeSubscription: async ({ packageName, subscriptionId, purchaseToken }) => {
        acknowledgeCalled = true;
        assert.equal(packageName, TEST_CONFIG.packageName);
        assert.equal(subscriptionId, "papertrade.pro.monthly");
        assert.equal(purchaseToken, SAMPLE_TOKEN);
      },
    });

    // Even if a client sends forged fields (packageName, status, entitled), they are ignored.
    const result = await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: SAMPLE_TOKEN,
        packageName: "com.forged.package",
        status: "ACTIVE",
        entitled: true,
      }),
      {
        config: TEST_CONFIG,
        gateway,
        store,
        nowMs: () => NOW_MS,
      },
    );

    assert.equal(acknowledgeCalled, true);
    assert.equal(result.packageName, TEST_CONFIG.packageName);
    assert.equal(result.status, "ACTIVE");
    assert.equal(result.entitled, true);
    assert.equal(result.acknowledgement.state, "ACKNOWLEDGED");

    const tokenHash = hashPurchaseToken(SAMPLE_TOKEN);
    const mapping = fakeDb.getDocument(PURCHASE_TOKEN_MAPPINGS_COLLECTION, tokenHash);
    assert.equal(mapping?.userId, "user-1");
    assert.equal(JSON.stringify(mapping).includes(SAMPLE_TOKEN), false);

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.entitled, true);
    assert.equal(sub?.acknowledgementState, "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED");
    assert.equal(sub?.acknowledgementResult, "ACKNOWLEDGED");
    assert.equal(JSON.stringify(sub).includes(SAMPLE_TOKEN), false);
  });

  it("rejects unauthenticated callers, unknown products, and invalid tokens", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const gateway = makeGateway();

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "verify",
          makeCallableRequest(undefined, {
            productId: "papertrade.pro.monthly",
            purchaseToken: SAMPLE_TOKEN,
          }),
          { config: TEST_CONFIG, gateway, store },
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "unauthenticated",
    );

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "verify",
          makeCallableRequest("user-1", {
            productId: "not.in.allowlist",
            purchaseToken: SAMPLE_TOKEN,
          }),
          { config: TEST_CONFIG, gateway, store },
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "invalid-argument",
    );

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "verify",
          makeCallableRequest("user-1", {
            productId: "papertrade.pro.monthly",
            purchaseToken: "short",
          }),
          { config: TEST_CONFIG, gateway, store },
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "invalid-argument",
    );
  });

  it("maps Google API 404 not-found and 503 unavailable errors via GoogleAndroidPublisherGateway", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());

    const notFoundClient = {
      purchases: {
        subscriptionsv2: {
          get: async () => {
            const err = new Error("Requested entity was not found.") as Error & {
              code: number;
            };
            err.code = 404;
            throw err;
          },
        },
        subscriptions: {
          acknowledge: async () => ({}),
        },
      },
    } as unknown as androidpublisher_v3.Androidpublisher;

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "verify",
          makeCallableRequest("user-1", {
            productId: "papertrade.pro.monthly",
            purchaseToken: SAMPLE_TOKEN,
          }),
          {
            config: TEST_CONFIG,
            gateway: new GoogleAndroidPublisherGateway(notFoundClient),
            store,
          },
        ),
      (err: unknown) =>
        err instanceof HttpsError &&
        err.code === "not-found" &&
        !err.message.includes(SAMPLE_TOKEN),
    );

    const unavailableClient = {
      purchases: {
        subscriptionsv2: {
          get: async () => {
            const err = new Error("Backend Error") as Error & { status: number };
            err.status = 503;
            throw err;
          },
        },
        subscriptions: {
          acknowledge: async () => ({}),
        },
      },
    } as unknown as androidpublisher_v3.Androidpublisher;

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "verify",
          makeCallableRequest("user-1", {
            productId: "papertrade.pro.monthly",
            purchaseToken: SAMPLE_TOKEN,
          }),
          {
            config: TEST_CONFIG,
            gateway: new GoogleAndroidPublisherGateway(unavailableClient),
            store,
          },
        ),
      (err: unknown) =>
        err instanceof HttpsError && err.code === "unavailable",
    );
  });

  it("rejects purchase token already owned by another UID without transferring ownership", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const gateway = makeGateway();

    await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-a", {
        productId: "papertrade.pro.monthly",
        purchaseToken: SAMPLE_TOKEN,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "verify",
          makeCallableRequest("user-b", {
            productId: "papertrade.pro.monthly",
            purchaseToken: SAMPLE_TOKEN,
          }),
          { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
        ),
      (err: unknown) =>
        err instanceof HttpsError && err.code === "permission-denied",
    );

    const tokenHash = hashPurchaseToken(SAMPLE_TOKEN);
    const mapping = fakeDb.getDocument(PURCHASE_TOKEN_MAPPINGS_COLLECTION, tokenHash);
    assert.equal(mapping?.userId, "user-a");
    assert.equal(fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-b"), undefined);
  });

  it("allows only one winner under two concurrent ownership claims", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const gateway = makeGateway();

    const [claimA, claimB] = await Promise.allSettled([
      verifySubscriptionPurchase(
        "verify",
        makeCallableRequest("user-a", {
          productId: "papertrade.pro.monthly",
          purchaseToken: SAMPLE_TOKEN,
        }),
        { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
      ),
      verifySubscriptionPurchase(
        "verify",
        makeCallableRequest("user-b", {
          productId: "papertrade.pro.monthly",
          purchaseToken: SAMPLE_TOKEN,
        }),
        { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
      ),
    ]);

    const fulfilled = [claimA, claimB].filter((r) => r.status === "fulfilled");
    const rejected = [claimA, claimB].filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(
      rejected[0].reason instanceof HttpsError &&
        rejected[0].reason.code === "permission-denied",
      true,
    );

    const tokenHash = hashPurchaseToken(SAMPLE_TOKEN);
    const mapping = fakeDb.getDocument(PURCHASE_TOKEN_MAPPINGS_COLLECTION, tokenHash);
    assert.equal(mapping?.userId, fulfilled[0].value.userId);
  });

  it("keeps verified entitlement when acknowledgement fails and reports failure explicitly", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
        latestOrderId: "GPA.7777-8888-9999-00000",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: FUTURE_ISO,
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
      acknowledgeSubscription: async () => {
        const err = new Error("Timeout") as Error & { status: number };
        err.status = 504;
        throw err;
      },
    });

    const result = await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: SAMPLE_TOKEN,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );

    assert.equal(result.entitled, true);
    assert.equal(result.status, "ACTIVE");
    assert.equal(result.acknowledgement.state, "ACKNOWLEDGEMENT_FAILED");
    assert.equal(result.acknowledgement.errorCode, "HTTP_504");

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.entitled, true);
    assert.equal(sub?.acknowledgementState, "ACKNOWLEDGEMENT_STATE_PENDING");
    assert.equal(sub?.acknowledgementResult, "ACKNOWLEDGEMENT_FAILED");
  });

  it("handles same-user linked-token replacement even when downgrade has earlier expiry", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const oldToken = "old_yearly_purchase_token_123456";
    const newToken = "new_monthly_purchase_token_654321";

    const gateway = makeGateway({
      getSubscriptionV2: async ({ purchaseToken }) => {
        if (purchaseToken === oldToken) {
          return {
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
            startTime: "2026-11-01T12:00:00.000Z",
            latestOrderId: "GPA.OLD-1",
            lineItems: [
              {
                productId: "papertrade.pro.yearly",
                expiryTime: "2027-11-01T12:00:00.000Z",
                autoRenewingPlan: { autoRenewEnabled: true },
              },
            ],
          };
        }
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          startTime: "2026-12-01T10:00:00.000Z",
          latestOrderId: "GPA.NEW-2",
          linkedPurchaseToken: oldToken,
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: "2026-12-31T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
    });

    await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.yearly",
        purchaseToken: oldToken,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );

    const replacement = await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: newToken,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS + 1000 },
    );

    assert.equal(replacement.applied, true);
    assert.equal(replacement.productId, "papertrade.pro.monthly");

    const oldHash = hashPurchaseToken(oldToken);
    const newHash = hashPurchaseToken(newToken);
    const oldMapping = fakeDb.getDocument(PURCHASE_TOKEN_MAPPINGS_COLLECTION, oldHash);
    const newMapping = fakeDb.getDocument(PURCHASE_TOKEN_MAPPINGS_COLLECTION, newHash);
    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");

    assert.equal(oldMapping?.supersededByTokenHash, newHash);
    assert.equal(newMapping?.linkedTokenHash, oldHash);
    assert.equal(sub?.tokenHash, newHash);
    assert.equal(sub?.productId, "papertrade.pro.monthly");
    assert.equal(JSON.stringify(sub).includes(oldToken), false);
    assert.equal(JSON.stringify(newMapping).includes(oldToken), false);
  });

  it("handles linked token with no prior mapping safely without fabricating ownership", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const unmappedOldToken = "unmapped_old_token_1234567890";
    const newToken = "new_token_with_unmapped_link_09876";

    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-12-01T10:00:00.000Z",
        linkedPurchaseToken: unmappedOldToken,
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: FUTURE_ISO,
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });

    const result = await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: newToken,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );

    assert.equal(result.applied, true);
    assert.equal(
      fakeDb.getDocument(
        PURCHASE_TOKEN_MAPPINGS_COLLECTION,
        hashPurchaseToken(unmappedOldToken),
      ),
      undefined,
    );
  });

  it("rejects replacement token when its linked token belongs to another user", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const userAToken = "user_a_owned_token_1234567890";
    const userBReplacementToken = "user_b_forged_replacement_09876";

    const gateway = makeGateway({
      getSubscriptionV2: async ({ purchaseToken }) => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        linkedPurchaseToken:
          purchaseToken === userBReplacementToken ? userAToken : undefined,
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: FUTURE_ISO,
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });

    await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-a", {
        productId: "papertrade.pro.monthly",
        purchaseToken: userAToken,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "verify",
          makeCallableRequest("user-b", {
            productId: "papertrade.pro.monthly",
            purchaseToken: userBReplacementToken,
          }),
          { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
        ),
      (err: unknown) =>
        err instanceof HttpsError && err.code === "permission-denied",
    );

    assert.equal(
      fakeDb.getDocument(
        PURCHASE_TOKEN_MAPPINGS_COLLECTION,
        hashPurchaseToken(userBReplacementToken),
      ),
      undefined,
    );
    assert.equal(fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-b"), undefined);
  });

  it("prevents an old superseded token from overwriting the current entitlement", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const oldToken = "superseded_old_token_1234567890";
    const newToken = "active_new_token_0987654321";
    let ackCallsForOldToken = 0;

    const gateway = makeGateway({
      getSubscriptionV2: async ({ purchaseToken }) => {
        if (purchaseToken === oldToken) {
          return {
            subscriptionState: "SUBSCRIPTION_STATE_CANCELED",
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
            startTime: "2026-11-01T12:00:00.000Z",
            lineItems: [
              {
                productId: "papertrade.pro.monthly",
                expiryTime: "2026-11-15T12:00:00.000Z",
              },
            ],
          };
        }
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          startTime: "2026-12-01T10:00:00.000Z",
          linkedPurchaseToken: oldToken,
          lineItems: [
            {
              productId: "papertrade.pro.yearly",
              expiryTime: "2027-12-01T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
      acknowledgeSubscription: async ({ purchaseToken }) => {
        if (purchaseToken === oldToken) {
          ackCallsForOldToken++;
        }
      },
    });

    await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: oldToken,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );

    await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.yearly",
        purchaseToken: newToken,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS + 1000 },
    );

    const staleRestore = await verifySubscriptionPurchase(
      "restore",
      makeCallableRequest("user-1", {
        purchaseToken: oldToken,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS + 2000 },
    );

    assert.equal(staleRestore.applied, false);
    assert.equal(staleRestore.productId, "papertrade.pro.yearly");
    assert.equal(staleRestore.status, "ACTIVE");
    assert.equal(staleRestore.entitled, true);
    assert.equal(ackCallsForOldToken, 0);

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.tokenHash, hashPurchaseToken(newToken));
    assert.equal(sub?.productId, "papertrade.pro.yearly");
  });

  it("prevents an older same-token response from reducing an already verified expiry", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const renewedExpiry = "2027-01-31T12:00:00.000Z";
    const olderExpiry = "2026-12-31T12:00:00.000Z";
    let callCount = 0;

    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        callCount++;
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: callCount === 1 ? "GPA.RENEWED" : "GPA.OLDER",
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: callCount === 1 ? renewedExpiry : olderExpiry,
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
    });

    const newerResult = await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: SAMPLE_TOKEN,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );
    assert.equal(newerResult.applied, true);

    const olderResult = await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: SAMPLE_TOKEN,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS + 1000 },
    );
    assert.equal(olderResult.applied, false);
    assert.equal(olderResult.expiryTimeMillis, Date.parse(renewedExpiry));

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.expiryTimeMillis, Date.parse(renewedExpiry));
    assert.equal(sub?.latestOrderId, "GPA.RENEWED");
  });

  it("resolves two different tokens racing for the same user deterministically", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const olderToken = "racing_older_token_1234567890";
    const newerToken = "racing_newer_token_0987654321";

    const gateway = makeGateway({
      getSubscriptionV2: async ({ purchaseToken }) => {
        if (purchaseToken === olderToken) {
          return {
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
            startTime: "2026-11-01T12:00:00.000Z",
            lineItems: [
              {
                productId: "papertrade.pro.monthly",
                expiryTime: "2026-12-31T12:00:00.000Z",
                autoRenewingPlan: { autoRenewEnabled: true },
              },
            ],
          };
        }
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          startTime: "2026-12-01T11:00:00.000Z",
          linkedPurchaseToken: olderToken,
          lineItems: [
            {
              productId: "papertrade.pro.yearly",
              expiryTime: "2027-12-01T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
    });

    const [res1, res2] = await Promise.all([
      verifySubscriptionPurchase(
        "verify",
        makeCallableRequest("user-1", {
          productId: "papertrade.pro.monthly",
          purchaseToken: olderToken,
        }),
        { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
      ),
      verifySubscriptionPurchase(
        "verify",
        makeCallableRequest("user-1", {
          productId: "papertrade.pro.yearly",
          purchaseToken: newerToken,
        }),
        { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS + 50 },
      ),
    ]);

    assert.equal(res2.applied, true);
    assert.equal(res1.productId === "papertrade.pro.monthly" || res1.applied === false, true);

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.tokenHash, hashPurchaseToken(newerToken));
    assert.equal(sub?.productId, "papertrade.pro.yearly");

    const oldMapping = fakeDb.getDocument(
      PURCHASE_TOKEN_MAPPINGS_COLLECTION,
      hashPurchaseToken(olderToken),
    );
    assert.equal(oldMapping?.supersededByTokenHash, hashPurchaseToken(newerToken));
  });

  it("prevents delayed acknowledgement from modifying a replacement subscription", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const oldToken = "ack_race_old_token_1234567890";
    const newToken = "ack_race_new_token_0987654321";

    let releaseOldAck!: () => void;
    const oldAckGate = new Promise<void>((resolve) => {
      releaseOldAck = resolve;
    });
    let notifyOldAckStarted!: () => void;
    const oldAckStarted = new Promise<void>((resolve) => {
      notifyOldAckStarted = resolve;
    });

    const gateway = makeGateway({
      getSubscriptionV2: async ({ purchaseToken }) => {
        if (purchaseToken === oldToken) {
          return {
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
            startTime: "2026-11-01T12:00:00.000Z",
            lineItems: [
              {
                productId: "papertrade.pro.monthly",
                expiryTime: "2026-12-31T12:00:00.000Z",
                autoRenewingPlan: { autoRenewEnabled: true },
              },
            ],
          };
        }
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
          startTime: "2026-12-01T11:00:00.000Z",
          linkedPurchaseToken: oldToken,
          lineItems: [
            {
              productId: "papertrade.pro.yearly",
              expiryTime: "2027-12-01T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
      acknowledgeSubscription: async ({ purchaseToken }) => {
        if (purchaseToken === oldToken) {
          notifyOldAckStarted();
          await oldAckGate;
          const err = new Error("Late ack failure") as Error & { status: number };
          err.status = 500;
          throw err;
        }
      },
    });

    const oldPromise = verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: oldToken,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );

    await oldAckStarted;

    // While oldToken's acknowledgement is in flight, newToken replaces subscriptions/user-1.
    const newResult = await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.yearly",
        purchaseToken: newToken,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS + 100 },
    );
    assert.equal(newResult.acknowledgement.state, "ACKNOWLEDGED");

    releaseOldAck();
    const oldResult = await oldPromise;
    assert.equal(oldResult.acknowledgement.state, "ACKNOWLEDGEMENT_FAILED");

    // Replacement subscription must remain ACKNOWLEDGED and untouched by oldToken's ack failure.
    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.tokenHash, hashPurchaseToken(newToken));
    assert.equal(sub?.acknowledgementState, "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED");
    assert.equal(sub?.acknowledgementResult, "ACKNOWLEDGED");
  });

  it("supports restore without productId and rejects restore with disallowed productId", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    let playCallCount = 0;

    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        playCallCount++;
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          lineItems: [
            {
              productId: "papertrade.pro.yearly",
              expiryTime: "2027-12-31T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
    });

    const restored = await verifySubscriptionPurchase(
      "restore",
      makeCallableRequest("user-1", {
        purchaseToken: SAMPLE_TOKEN,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );

    assert.equal(restored.action, "restore");
    assert.equal(restored.applied, true);
    assert.equal(restored.productId, "papertrade.pro.yearly");
    assert.equal(restored.entitled, true);

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "restore",
          makeCallableRequest("user-1", {
            productId: "disallowed.sku",
            purchaseToken: SAMPLE_TOKEN,
          }),
          { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "invalid-argument",
    );

    // Rejected disallowed productId must fail before hitting Google Play API.
    assert.equal(playCallCount, 1);
  });

  it("allows legitimate same-token renewal for the same user and preserves mapping createdAt", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    let cycle = 1;

    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        latestOrderId: cycle === 1 ? "GPA.CYCLE-1" : "GPA.CYCLE-2",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime:
              cycle === 1
                ? "2026-12-31T12:00:00.000Z"
                : "2027-01-31T12:00:00.000Z",
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });

    await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: SAMPLE_TOKEN,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS },
    );

    const tokenHash = hashPurchaseToken(SAMPLE_TOKEN);
    const initialMapping = fakeDb.getDocument(
      PURCHASE_TOKEN_MAPPINGS_COLLECTION,
      tokenHash,
    );

    cycle = 2;
    const renewed = await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: SAMPLE_TOKEN,
      }),
      { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS + 60_000 },
    );

    assert.equal(renewed.applied, true);
    assert.equal(renewed.entitled, true);
    assert.equal(
      renewed.expiryTimeMillis,
      Date.parse("2027-01-31T12:00:00.000Z"),
    );

    const updatedMapping = fakeDb.getDocument(
      PURCHASE_TOKEN_MAPPINGS_COLLECTION,
      tokenHash,
    );
    assert.equal(updatedMapping?.createdAt, initialMapping?.createdAt);
    assert.equal(updatedMapping?.latestOrderId, "GPA.CYCLE-2");
    assert.equal(updatedMapping?.supersededByTokenHash, null);
  });

  it("retries transient acknowledge errors via GoogleAndroidPublisherGateway and maps 400/403 API errors", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    let ackCalls = 0;

    const retryAckClient = {
      purchases: {
        subscriptionsv2: {
          get: async () => ({
            data: {
              subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
              acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
              latestOrderId: "GPA.ACK-RETRY-1",
              lineItems: [
                {
                  productId: "papertrade.pro.monthly",
                  expiryTime: FUTURE_ISO,
                  autoRenewingPlan: { autoRenewEnabled: true },
                },
              ],
            },
          }),
        },
        subscriptions: {
          acknowledge: async () => {
            ackCalls++;
            if (ackCalls === 1) {
              const err = new Error("Upstream 503") as Error & { status: number };
              err.status = 503;
              throw err;
            }
            return {};
          },
        },
      },
    } as unknown as androidpublisher_v3.Androidpublisher;

    const verified = await verifySubscriptionPurchase(
      "verify",
      makeCallableRequest("user-1", {
        productId: "papertrade.pro.monthly",
        purchaseToken: SAMPLE_TOKEN,
      }),
      {
        config: TEST_CONFIG,
        gateway: new GoogleAndroidPublisherGateway(retryAckClient, {
          maxRetries: 1,
          baseDelayMs: 1,
          maxDelayMs: 2,
          sleep: async () => {},
        }),
        store,
        nowMs: () => NOW_MS,
      },
    );
    assert.equal(verified.acknowledgement.state, "ACKNOWLEDGED");
    assert.equal(ackCalls, 2);

    const makeErrorGateway = (status: number) =>
      new GoogleAndroidPublisherGateway(
        {
          purchases: {
            subscriptionsv2: {
              get: async () => {
                const err = new Error(`HTTP ${status}`) as Error & { status: number };
                err.status = status;
                throw err;
              },
            },
            subscriptions: {
              acknowledge: async () => ({}),
            },
          },
        } as unknown as androidpublisher_v3.Androidpublisher,
        { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} },
      );

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "verify",
          makeCallableRequest("user-1", {
            productId: "papertrade.pro.monthly",
            purchaseToken: SAMPLE_TOKEN,
          }),
          { config: TEST_CONFIG, gateway: makeErrorGateway(403), store },
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "internal",
    );

    await assert.rejects(
      () =>
        verifySubscriptionPurchase(
          "verify",
          makeCallableRequest("user-1", {
            productId: "papertrade.pro.monthly",
            purchaseToken: SAMPLE_TOKEN,
          }),
          { config: TEST_CONFIG, gateway: makeErrorGateway(400), store },
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "invalid-argument",
    );
  });
});
