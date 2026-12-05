import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CallableRequest } from "firebase-functions/v2/https";
import { androidpublisher_v3 } from "googleapis";
import {
  handlePlayRtdn,
  handlePlayRtdnEvent,
} from "../src/handlers/rtdnPubSubHandler.js";
import { PlayConfig } from "../src/config/playConfig.js";
import {
  AndroidPublisherGateway,
  GoogleAndroidPublisherGateway,
} from "../src/services/androidPublisherService.js";
import {
  FirestoreRtdnEventStore,
  RTDN_EVENTS_COLLECTION,
} from "../src/services/rtdnEventStore.js";
import { processRtdnMessage } from "../src/services/rtdnService.js";
import { verifySubscriptionPurchase } from "../src/services/subscriptionRequestService.js";
import {
  FirestoreSubscriptionStore,
  hashPurchaseToken,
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
const SAMPLE_TOKEN = "rtdn_test_purchase_token_1234567890";

function encodeRtdnJson(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

function makeCallableRequest(uid: string, data: unknown): CallableRequest<unknown> {
  return {
    auth: { uid, token: {} as never, rawToken: "mock-id-token" },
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
        startTime: "2026-12-01T10:00:00.000Z",
        latestOrderId: "GPA.RTDN-1",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-12-31T12:00:00.000Z",
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      })),
    acknowledgeSubscription:
      overrides.acknowledgeSubscription ?? (async () => undefined),
  };
}

async function seedOwnedSubscription(
  fakeDb: InMemoryTransactionalFirestore,
  uid: string,
  purchaseToken: string,
  productId = "papertrade.pro.monthly",
  linkedPurchaseToken?: string,
) {
  const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
  const gateway = makeGateway({
    getSubscriptionV2: async () => ({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
      startTime: linkedPurchaseToken
        ? "2026-12-01T10:00:00.000Z"
        : "2026-11-01T10:00:00.000Z",
      latestOrderId: "GPA.SEED",
      linkedPurchaseToken,
      lineItems: [
        {
          productId,
          expiryTime: "2026-12-31T12:00:00.000Z",
          autoRenewingPlan: { autoRenewEnabled: true },
        },
      ],
    }),
  });

  await verifySubscriptionPurchase(
    "verify",
    makeCallableRequest(uid, { productId, purchaseToken }),
    { config: TEST_CONFIG, gateway, store, nowMs: () => NOW_MS - 10_000 },
  );
}

describe("processRtdnMessage", () => {
  it("re-verifies valid active subscription notification via Google Play API", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let apiCalls = 0;

    const gateway = makeGateway({
      getSubscriptionV2: async ({ packageName, purchaseToken }) => {
        apiCalls++;
        assert.equal(packageName, TEST_CONFIG.packageName);
        assert.equal(purchaseToken, SAMPLE_TOKEN);
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          startTime: "2026-11-01T10:00:00.000Z",
          latestOrderId: "GPA.PURCHASED-1",
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: "2027-01-15T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
    });

    const result = await processRtdnMessage(
      {
        messageId: "msg-active-1",
        data: encodeRtdnJson({
          version: "1.0",
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 4,
            purchaseToken: SAMPLE_TOKEN,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );

    assert.equal(apiCalls, 1);
    assert.equal(result.outcome, "PROCESSED");
    assert.equal(result.applied, true);
    assert.equal(result.entitled, true);
    assert.equal(result.status, "ACTIVE");

    const eventDoc = fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-active-1");
    assert.equal(eventDoc?.status, "PROCESSED");
    assert.equal(eventDoc?.notificationName, "SUBSCRIPTION_PURCHASED");
    assert.equal(eventDoc?.tokenHash, hashPurchaseToken(SAMPLE_TOKEN));
    assert.equal(JSON.stringify(eventDoc).includes(SAMPLE_TOKEN), false);
  });

  it("updates entitlement on renewal notification using latest API response", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    const renewedExpiry = "2027-02-01T12:00:00.000Z";

    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-11-01T10:00:00.000Z",
        latestOrderId: "GPA.RENEWAL-2",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: renewedExpiry,
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });

    const result = await processRtdnMessage(
      {
        messageId: "msg-renew-1",
        data: encodeRtdnJson({
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 2,
            purchaseToken: SAMPLE_TOKEN,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );

    assert.equal(result.outcome, "PROCESSED");
    assert.equal(result.applied, true);
    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.expiryTimeMillis, Date.parse(renewedExpiry));
    assert.equal(sub?.latestOrderId, "GPA.RENEWAL-2");
  });

  it("keeps entitlement active until expiry on cancellation notification when Play reports unexpired CANCELED", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());

    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_CANCELED",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-11-01T10:00:00.000Z",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-12-31T12:00:00.000Z",
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });

    const result = await processRtdnMessage(
      {
        messageId: "msg-cancel-1",
        data: encodeRtdnJson({
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 3,
            purchaseToken: SAMPLE_TOKEN,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );

    assert.equal(result.outcome, "PROCESSED");
    assert.equal(result.status, "CANCELED");
    assert.equal(result.entitled, true);

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.status, "CANCELED");
    assert.equal(sub?.entitled, true);
    assert.equal(sub?.autoRenewing, false);
  });

  it("revokes entitlement when Play reports EXPIRED subscription", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());

    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_EXPIRED",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-11-01T10:00:00.000Z",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-12-31T12:00:00.000Z",
          },
        ],
      }),
    });

    const result = await processRtdnMessage(
      {
        messageId: "msg-expired-1",
        data: encodeRtdnJson({
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 13,
            purchaseToken: SAMPLE_TOKEN,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );

    assert.equal(result.outcome, "PROCESSED");
    assert.equal(result.status, "EXPIRED");
    assert.equal(result.entitled, false);

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.entitled, false);
    assert.equal(sub?.status, "EXPIRED");
  });

  it("processes duplicate Pub/Sub messageId only once", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let apiCalls = 0;

    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        apiCalls++;
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          startTime: "2026-11-01T10:00:00.000Z",
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: "2027-01-31T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
    });

    const envelope = {
      messageId: "msg-dup-1",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    const first = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => NOW_MS,
    });
    const second = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => NOW_MS + 1000,
    });

    assert.equal(first.outcome, "PROCESSED");
    assert.equal(second.outcome, "DUPLICATE_SKIPPED");
    assert.equal(second.applied, false);
    assert.equal(apiCalls, 1);
  });

  it("deduplicates concurrent duplicate deliveries safely", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let apiCalls = 0;

    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        apiCalls++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          startTime: "2026-11-01T10:00:00.000Z",
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: "2027-01-31T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
    });

    const envelope = {
      messageId: "msg-concurrent-dup",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    const [a, b] = await Promise.all([
      processRtdnMessage(envelope, {
        config: TEST_CONFIG,
        gateway,
        store,
        eventStore,
        nowMs: () => NOW_MS,
      }),
      processRtdnMessage(envelope, {
        config: TEST_CONFIG,
        gateway,
        store,
        eventStore,
        nowMs: () => NOW_MS,
      }),
    ]);

    const outcomes = [a.outcome, b.outcome].sort();
    assert.deepEqual(outcomes, ["DUPLICATE_IN_FLIGHT", "PROCESSED"]);
    assert.equal(apiCalls, 1);
  });

  it("does not grant entitlement or invent mapping for unknown purchase token", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let apiCalls = 0;

    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        apiCalls++;
        return {};
      },
    });

    const result = await processRtdnMessage(
      {
        messageId: "msg-unmapped-1",
        data: encodeRtdnJson({
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 4,
            purchaseToken: SAMPLE_TOKEN,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );

    assert.equal(result.outcome, "UNMAPPED_TOKEN");
    assert.equal(result.applied, false);
    assert.equal(result.userId, null);
    assert.equal(apiCalls, 0);

    const eventDoc = fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-unmapped-1");
    assert.equal(eventDoc?.status, "UNMAPPED_TOKEN");
    assert.equal(eventDoc?.tokenHash, hashPurchaseToken(SAMPLE_TOKEN));
    assert.equal(JSON.stringify(eventDoc).includes(SAMPLE_TOKEN), false);
    assert.equal(await store.getPurchaseTokenMapping(hashPurchaseToken(SAMPLE_TOKEN)), null);
  });

  it("rejects wrong packageName without calling Google Play API", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let apiCalls = 0;

    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        apiCalls++;
        return {};
      },
    });

    const result = await processRtdnMessage(
      {
        messageId: "msg-wrong-pkg",
        data: encodeRtdnJson({
          packageName: "com.other.unrelated.app",
          eventTimeMillis: String(NOW_MS),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 2,
            purchaseToken: SAMPLE_TOKEN,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );

    assert.equal(result.outcome, "IGNORED_WRONG_PACKAGE");
    assert.equal(apiCalls, 0);
    const eventDoc = fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-wrong-pkg");
    assert.equal(eventDoc?.status, "IGNORED_WRONG_PACKAGE");
  });

  it("handles malformed base64 and invalid JSON safely", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    const gateway = makeGateway();

    const badBase64 = await processRtdnMessage(
      { messageId: "msg-bad-b64", data: "not!valid!base64!!!" },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );
    assert.equal(badBase64.outcome, "IGNORED_MALFORMED");
    assert.equal(
      fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-bad-b64")?.errorCode,
      "INVALID_BASE64",
    );

    const badJson = await processRtdnMessage(
      {
        messageId: "msg-bad-json",
        data: Buffer.from("{broken-json", "utf8").toString("base64"),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );
    assert.equal(badJson.outcome, "IGNORED_MALFORMED");
    assert.equal(
      fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-bad-json")?.errorCode,
      "INVALID_JSON",
    );
  });

  it("handles testNotification without modifying entitlements", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);
    const beforeSub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let apiCalls = 0;

    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        apiCalls++;
        return {};
      },
    });

    const result = await processRtdnMessage(
      {
        messageId: "msg-test-1",
        data: encodeRtdnJson({
          version: "1.0",
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS),
          testNotification: { version: "1.0" },
        }),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );

    assert.equal(result.outcome, "PROCESSED_TEST");
    assert.equal(result.applied, false);
    assert.equal(apiCalls, 0);
    assert.deepEqual(fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1"), beforeSub);
    assert.equal(
      fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-test-1")?.status,
      "PROCESSED_TEST",
    );
  });

  it("marks FAILED and propagates error on transient Google API failure, then succeeds on retry", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let attempt = 0;

    const mockClient = {
      purchases: {
        subscriptionsv2: {
          get: async () => {
            attempt++;
            if (attempt <= 3) {
              const err = new Error("Upstream Play timeout") as Error & {
                status: number;
              };
              err.status = 503;
              throw err;
            }
            return {
              data: {
                subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
                acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
                startTime: "2026-11-01T10:00:00.000Z",
                lineItems: [
                  {
                    productId: "papertrade.pro.monthly",
                    expiryTime: "2027-02-01T12:00:00.000Z",
                    autoRenewingPlan: { autoRenewEnabled: true },
                  },
                ],
              },
            };
          },
        },
        subscriptions: {
          acknowledge: async () => ({}),
        },
      },
    } as unknown as androidpublisher_v3.Androidpublisher;

    const gateway = new GoogleAndroidPublisherGateway(mockClient, {
      maxRetries: 2,
      baseDelayMs: 1,
      maxDelayMs: 5,
    });
    const envelope = {
      messageId: "msg-api-retry",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    await assert.rejects(
      () =>
        processRtdnMessage(envelope, {
          config: TEST_CONFIG,
          gateway,
          store,
          eventStore,
          nowMs: () => NOW_MS,
        }),
      (err: unknown) =>
        err instanceof Error && err.message.includes("unavailable"),
    );

    const failedDoc = fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-api-retry");
    assert.equal(failedDoc?.status, "FAILED");
    assert.equal(failedDoc?.attemptCount, 1);

    const retried = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => NOW_MS + 5000,
    });
    assert.equal(retried.outcome, "PROCESSED");
    assert.equal(retried.applied, true);

    const processedDoc = fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-api-retry");
    assert.equal(processedDoc?.status, "PROCESSED");
    assert.equal(processedDoc?.attemptCount, 2);
  });

  it("marks FAILED and propagates error on Firestore persistence failure, then succeeds on retry", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-11-01T10:00:00.000Z",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2027-02-01T12:00:00.000Z",
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });

    const envelope = {
      messageId: "msg-db-retry",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    // Claim succeeds (1st transaction), saveVerifiedSubscription fails (2nd transaction).
    let txCalls = 0;
    const originalRunTx = fakeDb.runTransaction.bind(fakeDb);
    fakeDb.runTransaction = async (fn) => {
      txCalls++;
      if (txCalls === 2) {
        throw new Error("Simulated transient Firestore write error");
      }
      return originalRunTx(fn);
    };

    await assert.rejects(() =>
      processRtdnMessage(envelope, {
        config: TEST_CONFIG,
        gateway,
        store,
        eventStore,
        nowMs: () => NOW_MS,
      }),
    );

    const failedDoc = fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-db-retry");
    assert.equal(failedDoc?.status, "FAILED");
    assert.equal(failedDoc?.attemptCount, 1);

    const retried = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => NOW_MS + 5000,
    });
    assert.equal(retried.outcome, "PROCESSED");
    assert.equal(retried.applied, true);

    const processedDoc = fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-db-retry");
    assert.equal(processedDoc?.status, "PROCESSED");
    assert.equal(processedDoc?.attemptCount, 2);
  });

  it("prevents an old superseded token notification from overwriting replacement entitlement", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    const oldToken = "rtdn_old_superseded_token_12345";
    const newToken = "rtdn_new_replacement_token_67890";

    await seedOwnedSubscription(fakeDb, "user-1", oldToken, "papertrade.pro.monthly");
    await seedOwnedSubscription(
      fakeDb,
      "user-1",
      newToken,
      "papertrade.pro.yearly",
      oldToken,
    );

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());

    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_EXPIRED",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-11-01T10:00:00.000Z",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-11-15T12:00:00.000Z",
          },
        ],
      }),
    });

    const result = await processRtdnMessage(
      {
        messageId: "msg-superseded-1",
        data: encodeRtdnJson({
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 13,
            purchaseToken: oldToken,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );

    assert.equal(result.outcome, "PROCESSED");
    assert.equal(result.applied, false);
    assert.equal(result.entitled, true);
    assert.equal(result.status, "ACTIVE");

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.tokenHash, hashPurchaseToken(newToken));
    assert.equal(sub?.productId, "papertrade.pro.yearly");
    assert.equal(sub?.entitled, true);
  });

  it("handles unknown notificationType safely without granting entitlement from notificationType", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());

    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-11-01T10:00:00.000Z",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-12-31T12:00:00.000Z",
          },
        ],
      }),
    });

    const result = await processRtdnMessage(
      {
        messageId: "msg-unknown-type-1",
        data: encodeRtdnJson({
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 999,
            purchaseToken: SAMPLE_TOKEN,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      { config: TEST_CONFIG, gateway, store, eventStore, nowMs: () => NOW_MS },
    );

    assert.equal(result.outcome, "PROCESSED");
    assert.equal(result.status, "ON_HOLD");
    assert.equal(result.entitled, false);

    const eventDoc = fakeDb.getDocument(
      RTDN_EVENTS_COLLECTION,
      "msg-unknown-type-1",
    );
    assert.equal(eventDoc?.notificationType, 999);
    assert.equal(eventDoc?.notificationName, "UNKNOWN");
    assert.equal(eventDoc?.entitled, false);
  });

  it("prevents a stale worker from finalizing after another worker reclaimed an expired lease", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let currentTimeMs = NOW_MS;

    let releaseWorker1!: () => void;
    const worker1Gate = new Promise<void>((resolve) => {
      releaseWorker1 = resolve;
    });
    let notifyWorker1Started!: () => void;
    const worker1Started = new Promise<void>((resolve) => {
      notifyWorker1Started = resolve;
    });

    let callIndex = 0;
    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        callIndex++;
        if (callIndex === 1) {
          notifyWorker1Started();
          await worker1Gate;
          return {
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
            startTime: "2026-11-01T10:00:00.000Z",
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
          startTime: "2026-11-01T10:00:00.000Z",
          latestOrderId: "GPA.WORKER-2",
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: "2027-02-01T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
    });

    const envelope = {
      messageId: "msg-lease-reclaim-1",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    const worker1Promise = processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => currentTimeMs,
      leaseDurationMs: 1_000,
    });

    await worker1Started;
    // Advance clock past Worker 1's 1,000ms lease while Worker 1 is still stalled.
    currentTimeMs += 2_000;

    const worker2Result = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => currentTimeMs,
      leaseDurationMs: 1_000,
    });
    assert.equal(worker2Result.outcome, "PROCESSED");
    assert.equal(worker2Result.applied, true);

    releaseWorker1();
    const worker1Result = await worker1Promise;
    assert.equal(worker1Result.outcome, "STALE_CLAIM_IGNORED");
    assert.equal(worker1Result.applied, false);

    const eventDoc = fakeDb.getDocument(
      RTDN_EVENTS_COLLECTION,
      "msg-lease-reclaim-1",
    );
    assert.equal(eventDoc?.status, "PROCESSED");
    assert.equal(eventDoc?.attemptCount, 2);
    assert.equal(eventDoc?.activeClaimId, null);

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(
      sub?.expiryTimeMillis,
      Date.parse("2027-02-01T12:00:00.000Z"),
    );
  });

  it("prevents a timed-out stale worker failure from overwriting a reclaimed active or processed event", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let currentTimeMs = NOW_MS;

    let releaseWorker1Fail!: () => void;
    const worker1Gate = new Promise<void>((resolve) => {
      releaseWorker1Fail = resolve;
    });
    let notifyWorker1Started!: () => void;
    const worker1Started = new Promise<void>((resolve) => {
      notifyWorker1Started = resolve;
    });

    let callIndex = 0;
    const mockClient = {
      purchases: {
        subscriptionsv2: {
          get: async () => {
            callIndex++;
            if (callIndex === 1) {
              notifyWorker1Started();
              await worker1Gate;
              const err = new Error("Worker 1 late timeout") as Error & {
                status: number;
              };
              err.status = 504;
              throw err;
            }
            return {
              data: {
                subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
                acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
                startTime: "2026-11-01T10:00:00.000Z",
                lineItems: [
                  {
                    productId: "papertrade.pro.monthly",
                    expiryTime: "2027-03-01T12:00:00.000Z",
                    autoRenewingPlan: { autoRenewEnabled: true },
                  },
                ],
              },
            };
          },
        },
        subscriptions: {
          acknowledge: async () => ({}),
        },
      },
    } as unknown as androidpublisher_v3.Androidpublisher;

    const gateway = new GoogleAndroidPublisherGateway(mockClient, {
      maxRetries: 0,
    });
    const envelope = {
      messageId: "msg-lease-overrun-fail",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    const worker1Promise = processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => currentTimeMs,
      leaseDurationMs: 1_000,
    });

    await worker1Started;
    currentTimeMs += 2_000;

    const worker2Result = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => currentTimeMs,
      leaseDurationMs: 1_000,
    });
    assert.equal(worker2Result.outcome, "PROCESSED");

    releaseWorker1Fail();
    await assert.rejects(() => worker1Promise);

    // Worker 1's late failure must NOT overwrite Worker 2's PROCESSED status with FAILED.
    const eventDoc = fakeDb.getDocument(
      RTDN_EVENTS_COLLECTION,
      "msg-lease-overrun-fail",
    );
    assert.equal(eventDoc?.status, "PROCESSED");
    assert.equal(eventDoc?.attemptCount, 2);
  });

  it("distinguishes permanent Google Play 4xx (404/410) from retryable errors (403/429)", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());

    const makeStatusClient = (statusCode: number) =>
      new GoogleAndroidPublisherGateway(
        {
          purchases: {
            subscriptionsv2: {
              get: async () => {
                const err = new Error(`HTTP ${statusCode}`) as Error & {
                  status: number;
                };
                err.status = statusCode;
                throw err;
              },
            },
            subscriptions: {
              acknowledge: async () => ({}),
            },
          },
        } as unknown as androidpublisher_v3.Androidpublisher,
        { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 },
      );

    const makeEnvelope = (messageId: string) => ({
      messageId,
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    });

    const res404 = await processRtdnMessage(makeEnvelope("msg-err-404"), {
      config: TEST_CONFIG,
      gateway: makeStatusClient(404),
      store,
      eventStore,
      nowMs: () => NOW_MS,
    });
    assert.equal(res404.outcome, "FAILED_PERMANENT");
    assert.equal(
      fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-err-404")?.status,
      "FAILED_PERMANENT",
    );

    const res410 = await processRtdnMessage(makeEnvelope("msg-err-410"), {
      config: TEST_CONFIG,
      gateway: makeStatusClient(410),
      store,
      eventStore,
      nowMs: () => NOW_MS,
    });
    assert.equal(res410.outcome, "FAILED_PERMANENT");

    const res400 = await processRtdnMessage(makeEnvelope("msg-err-400"), {
      config: TEST_CONFIG,
      gateway: makeStatusClient(400),
      store,
      eventStore,
      nowMs: () => NOW_MS,
    });
    assert.equal(res400.outcome, "FAILED_PERMANENT");

    const res422 = await processRtdnMessage(makeEnvelope("msg-err-422"), {
      config: TEST_CONFIG,
      gateway: makeStatusClient(422),
      store,
      eventStore,
      nowMs: () => NOW_MS,
    });
    assert.equal(res422.outcome, "FAILED_PERMANENT");

    await assert.rejects(() =>
      processRtdnMessage(makeEnvelope("msg-err-429"), {
        config: TEST_CONFIG,
        gateway: makeStatusClient(429),
        store,
        eventStore,
        nowMs: () => NOW_MS,
      }),
    );
    assert.equal(
      fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-err-429")?.status,
      "FAILED",
    );

    await assert.rejects(() =>
      processRtdnMessage(makeEnvelope("msg-err-403"), {
        config: TEST_CONFIG,
        gateway: makeStatusClient(403),
        store,
        eventStore,
        nowMs: () => NOW_MS,
      }),
    );
    assert.equal(
      fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-err-403")?.status,
      "FAILED",
    );
  });

  it("configures Pub/Sub retry=true and NACKs DUPLICATE_IN_FLIGHT until crashed worker lease expires", async () => {
    const endpoint = (
      handlePlayRtdn as unknown as {
        __endpoint?: {
          timeoutSeconds?: number;
          eventTrigger?: { retry?: boolean };
        };
      }
    ).__endpoint;
    assert.equal(endpoint?.eventTrigger?.retry, true);
    assert.equal(endpoint?.timeoutSeconds, 60);

    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let currentTimeMs = NOW_MS;

    // Simulate Worker 1 crashing mid-flight after claiming the lease without finalizing.
    const crashedClaim = await eventStore.claimEvent({
      messageId: "msg-crash-recover-1",
      kind: "subscriptionNotification",
      packageName: TEST_CONFIG.packageName,
      subscriptionId: "papertrade.pro.monthly",
      notificationType: 2,
      notificationName: "SUBSCRIPTION_RENEWED",
      eventTimeMillis: String(NOW_MS),
      tokenHash: hashPurchaseToken(SAMPLE_TOKEN),
      nowMs: currentTimeMs,
      leaseDurationMs: 1_000,
    });
    assert.equal(crashedClaim.acquired, true);

    let apiCalls = 0;
    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        apiCalls++;
        return {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          startTime: "2026-11-01T10:00:00.000Z",
          latestOrderId: "GPA.RECOVERED-1",
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: "2027-04-01T12:00:00.000Z",
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        };
      },
    });

    const envelope = {
      messageId: "msg-crash-recover-1",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    // Delivery while lease is active must throw (NACK) so Pub/Sub retries later.
    await assert.rejects(
      () =>
        handlePlayRtdnEvent(envelope, {
          config: TEST_CONFIG,
          gateway,
          store,
          eventStore,
          nowMs: () => currentTimeMs,
          leaseDurationMs: 1_000,
        }),
      (err: unknown) =>
        err instanceof Error && err.message.includes("in flight"),
    );
    assert.equal(apiCalls, 0);

    // Once the crashed worker's lease expires, Pub/Sub retry reclaims and completes it.
    currentTimeMs += 2_000;
    const recovered = await handlePlayRtdnEvent(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => currentTimeMs,
      leaseDurationMs: 1_000,
    });
    assert.equal(recovered.outcome, "PROCESSED");
    assert.equal(recovered.applied, true);
    assert.equal(apiCalls, 1);

    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(
      sub?.expiryTimeMillis,
      Date.parse("2027-04-01T12:00:00.000Z"),
    );

    // Subsequent duplicate Pub/Sub delivery ACKs cleanly as DUPLICATE_SKIPPED.
    const dupAfterProcessed = await handlePlayRtdnEvent(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => currentTimeMs + 1_000,
      leaseDurationMs: 1_000,
    });
    assert.equal(dupAfterProcessed.outcome, "DUPLICATE_SKIPPED");
    assert.equal(apiCalls, 1);
  });

  it("fences stale worker before subscription persistence even when expiryTimeMillis is equal", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    let currentTimeMs = NOW_MS;

    let releaseWorker1!: () => void;
    const worker1Gate = new Promise<void>((resolve) => {
      releaseWorker1 = resolve;
    });
    let notifyWorker1Started!: () => void;
    const worker1Started = new Promise<void>((resolve) => {
      notifyWorker1Started = resolve;
    });

    let callIndex = 0;
    const gateway = makeGateway({
      getSubscriptionV2: async () => {
        callIndex++;
        if (callIndex === 1) {
          notifyWorker1Started();
          await worker1Gate;
          return {
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
            startTime: "2026-11-01T10:00:00.000Z",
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
          subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          startTime: "2026-11-01T10:00:00.000Z",
          lineItems: [
            {
              productId: "papertrade.pro.monthly",
              expiryTime: "2026-12-31T12:00:00.000Z",
            },
          ],
        };
      },
    });

    const envelope = {
      messageId: "msg-fence-equal-expiry",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 5,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    const worker1Promise = processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => currentTimeMs,
      leaseDurationMs: 1_000,
    });

    await worker1Started;
    currentTimeMs += 2_000;

    const worker2Result = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => currentTimeMs,
      leaseDurationMs: 1_000,
    });
    assert.equal(worker2Result.outcome, "PROCESSED");
    assert.equal(worker2Result.status, "ON_HOLD");
    assert.equal(worker2Result.entitled, false);

    releaseWorker1();
    const worker1Result = await worker1Promise;
    assert.equal(worker1Result.outcome, "STALE_CLAIM_IGNORED");
    assert.equal(worker1Result.applied, false);

    // Worker 1's stale ACTIVE response must NOT overwrite Worker 2's ON_HOLD entitlement.
    const sub = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(sub?.status, "ON_HOLD");
    assert.equal(sub?.entitled, false);
  });

  it("caps transient RTDN retries at maxAttempts and marks FAILED_PERMANENT", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    const gateway = new GoogleAndroidPublisherGateway(
      {
        purchases: {
          subscriptionsv2: {
            get: async () => {
              const err = new Error("Persistent 503") as Error & { status: number };
              err.status = 503;
              throw err;
            },
          },
          subscriptions: {
            acknowledge: async () => ({}),
          },
        },
      } as unknown as androidpublisher_v3.Androidpublisher,
      { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
    );

    const envelope = {
      messageId: "msg-max-retries-1",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    for (let i = 1; i <= 2; i++) {
      await assert.rejects(() =>
        processRtdnMessage(envelope, {
          config: TEST_CONFIG,
          gateway,
          store,
          eventStore,
          nowMs: () => NOW_MS + i * 1000,
          maxAttempts: 3,
        }),
      );
      const doc = fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-max-retries-1");
      assert.equal(doc?.status, "FAILED");
      assert.equal(doc?.attemptCount, i);
    }

    // 3rd attempt hits maxAttempts=3 and stops retrying cleanly.
    const finalAttempt = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => NOW_MS + 3000,
      maxAttempts: 3,
    });
    assert.equal(finalAttempt.outcome, "FAILED_PERMANENT");
    assert.equal(finalAttempt.applied, false);

    const finalDoc = fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-max-retries-1");
    assert.equal(finalDoc?.status, "FAILED_PERMANENT");
    assert.equal(finalDoc?.errorCode, "MAX_RETRIES_EXCEEDED");
    assert.equal(finalDoc?.attemptCount, 3);

    // Further delivery is skipped immediately.
    const fourthAttempt = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => NOW_MS + 4000,
      maxAttempts: 3,
    });
    assert.equal(fourthAttempt.outcome, "DUPLICATE_SKIPPED");
  });

  it("recovers safely when finalizeEvent fails after saveVerifiedSubscription succeeds", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());
    const gateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-11-01T10:00:00.000Z",
        latestOrderId: "GPA.PARTIAL-1",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2027-05-01T12:00:00.000Z",
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });

    const envelope = {
      messageId: "msg-partial-finalize",
      data: encodeRtdnJson({
        packageName: TEST_CONFIG.packageName,
        eventTimeMillis: String(NOW_MS),
        subscriptionNotification: {
          version: "1.0",
          notificationType: 2,
          purchaseToken: SAMPLE_TOKEN,
          subscriptionId: "papertrade.pro.monthly",
        },
      }),
    };

    // Tx 1 = claimEvent (succeeds), Tx 2 = saveVerifiedSubscription (succeeds),
    // Tx 3 = finalizeEvent PROCESSED (fails), Tx 4 = catch finalizeEvent FAILED (succeeds).
    let txCalls = 0;
    const originalRunTx = fakeDb.runTransaction.bind(fakeDb);
    fakeDb.runTransaction = async (fn) => {
      txCalls++;
      if (txCalls === 3) {
        throw new Error("Simulated finalizeEvent transaction failure");
      }
      return originalRunTx(fn);
    };

    await assert.rejects(() =>
      processRtdnMessage(envelope, {
        config: TEST_CONFIG,
        gateway,
        store,
        eventStore,
        nowMs: () => NOW_MS,
      }),
    );

    const failedDoc = fakeDb.getDocument(
      RTDN_EVENTS_COLLECTION,
      "msg-partial-finalize",
    );
    assert.equal(failedDoc?.status, "FAILED");
    assert.equal(
      fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1")?.expiryTimeMillis,
      Date.parse("2027-05-01T12:00:00.000Z"),
    );

    // Pub/Sub retry re-claims, idempotently checks subscription, and finalizes PROCESSED.
    const retried = await processRtdnMessage(envelope, {
      config: TEST_CONFIG,
      gateway,
      store,
      eventStore,
      nowMs: () => NOW_MS + 5000,
    });
    assert.equal(retried.outcome, "PROCESSED");
    assert.equal(retried.applied, true);
    assert.equal(
      fakeDb.getDocument(RTDN_EVENTS_COLLECTION, "msg-partial-finalize")?.status,
      "PROCESSED",
    );
  });

  it("revokes entitlement immediately on SUBSCRIPTION_REVOKED with shortened expiryTime and blocks stale ACTIVE overwrite", async () => {
    const fakeDb = new InMemoryTransactionalFirestore();
    await seedOwnedSubscription(fakeDb, "user-1", SAMPLE_TOKEN);

    const store = new FirestoreSubscriptionStore(fakeDb.asFirestore());
    const eventStore = new FirestoreRtdnEventStore(fakeDb.asFirestore());

    // Seeded expiry is 2026-12-31; revocation shortens expiryTime to 2026-12-01T11:59:00Z.
    const revokedGateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_EXPIRED",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-11-01T10:00:00.000Z",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-12-01T11:59:00.000Z",
          },
        ],
      }),
    });

    const revokedResult = await processRtdnMessage(
      {
        messageId: "msg-revoked-1",
        data: encodeRtdnJson({
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 12,
            purchaseToken: SAMPLE_TOKEN,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      {
        config: TEST_CONFIG,
        gateway: revokedGateway,
        store,
        eventStore,
        nowMs: () => NOW_MS,
      },
    );

    assert.equal(revokedResult.outcome, "PROCESSED");
    assert.equal(revokedResult.applied, true);
    assert.equal(revokedResult.status, "EXPIRED");
    assert.equal(revokedResult.entitled, false);

    const subAfterRevoke = fakeDb.getDocument(SUBSCRIPTIONS_COLLECTION, "user-1");
    assert.equal(subAfterRevoke?.status, "EXPIRED");
    assert.equal(subAfterRevoke?.entitled, false);
    assert.equal(
      subAfterRevoke?.expiryTimeMillis,
      Date.parse("2026-12-01T11:59:00.000Z"),
    );

    // An out-of-order/delayed ACTIVE notification for the same token must not re-enable entitlement.
    const delayedActiveGateway = makeGateway({
      getSubscriptionV2: async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        startTime: "2026-11-01T10:00:00.000Z",
        lineItems: [
          {
            productId: "papertrade.pro.monthly",
            expiryTime: "2026-12-31T12:00:00.000Z",
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });

    const delayedActiveResult = await processRtdnMessage(
      {
        messageId: "msg-delayed-active-after-revoke",
        data: encodeRtdnJson({
          packageName: TEST_CONFIG.packageName,
          eventTimeMillis: String(NOW_MS - 5000),
          subscriptionNotification: {
            version: "1.0",
            notificationType: 4,
            purchaseToken: SAMPLE_TOKEN,
            subscriptionId: "papertrade.pro.monthly",
          },
        }),
      },
      {
        config: TEST_CONFIG,
        gateway: delayedActiveGateway,
        store,
        eventStore,
        nowMs: () => NOW_MS + 1000,
      },
    );

    assert.equal(delayedActiveResult.outcome, "PROCESSED");
    assert.equal(delayedActiveResult.applied, false);
    assert.equal(delayedActiveResult.status, "EXPIRED");
    assert.equal(delayedActiveResult.entitled, false);
  });

  it("enforces request timeouts, bounded exponential backoff, and accurate error classification in GoogleAndroidPublisherGateway", async () => {
    const recordedDelays: number[] = [];
    let getCalls = 0;

    // 1. Timeout followed by 429 then success on 3rd attempt (2 retries).
    const recoveringClient = {
      purchases: {
        subscriptionsv2: {
          get: async () => {
            getCalls++;
            if (getCalls === 1) {
              // Hang longer than timeoutMs=20ms.
              return await new Promise(() => {});
            }
            if (getCalls === 2) {
              const err = new Error("Rate limited") as Error & {
                response: { status: number };
              };
              err.response = { status: 429 };
              throw err;
            }
            return {
              data: {
                subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
                acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
                lineItems: [
                  {
                    productId: "papertrade.pro.monthly",
                    expiryTime: "2027-01-01T00:00:00.000Z",
                  },
                ],
              },
            };
          },
        },
        subscriptions: {
          acknowledge: async () => ({}),
        },
      },
    } as unknown as androidpublisher_v3.Androidpublisher;

    const recoveringGateway = new GoogleAndroidPublisherGateway(recoveringClient, {
      timeoutMs: 20,
      maxRetries: 2,
      baseDelayMs: 100,
      maxDelayMs: 300,
      sleep: async (ms) => {
        recordedDelays.push(ms);
      },
      random: () => 1,
    });

    const data = await recoveringGateway.getSubscriptionV2({
      packageName: TEST_CONFIG.packageName,
      purchaseToken: SAMPLE_TOKEN,
    });
    assert.equal(data.subscriptionState, "SUBSCRIPTION_STATE_ACTIVE");
    assert.equal(getCalls, 3);
    assert.deepEqual(recordedDelays, [100, 200]);

    // 2. Permanent 400 / 422 and auth 401/403 do NOT trigger in-process retries.
    for (const statusCode of [400, 422, 401, 403]) {
      let calls = 0;
      const gateway = new GoogleAndroidPublisherGateway(
        {
          purchases: {
            subscriptionsv2: {
              get: async () => {
                calls++;
                const err = new Error(`HTTP ${statusCode}`) as Error & {
                  status: number;
                };
                err.status = statusCode;
                throw err;
              },
            },
            subscriptions: {
              acknowledge: async () => ({}),
            },
          },
        } as unknown as androidpublisher_v3.Androidpublisher,
        {
          maxRetries: 2,
          baseDelayMs: 10,
          sleep: async () => {},
        },
      );

      await assert.rejects(
        () =>
          gateway.getSubscriptionV2({
            packageName: TEST_CONFIG.packageName,
            purchaseToken: SAMPLE_TOKEN,
          }),
        (err: unknown) =>
          err instanceof Error &&
          "code" in err &&
          (statusCode === 401 || statusCode === 403
            ? err.code === "PLAY_API_AUTH_ERROR"
            : err.code === "INVALID_PLAY_REQUEST"),
      );
      assert.equal(calls, 1);
    }

    // 3. Network error ECONNRESET retries up to maxRetries and then fails as PLAY_API_UNAVAILABLE.
    let netCalls = 0;
    const netGateway = new GoogleAndroidPublisherGateway(
      {
        purchases: {
          subscriptionsv2: {
            get: async () => {
              netCalls++;
              const err = new Error("socket hang up") as Error & { code: string };
              err.code = "ECONNRESET";
              throw err;
            },
          },
          subscriptions: {
            acknowledge: async () => ({}),
          },
        },
      } as unknown as androidpublisher_v3.Androidpublisher,
      { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 4, sleep: async () => {} },
    );

    await assert.rejects(
      () =>
        netGateway.getSubscriptionV2({
          packageName: TEST_CONFIG.packageName,
          purchaseToken: SAMPLE_TOKEN,
        }),
      (err: unknown) =>
        err instanceof Error &&
        "code" in err &&
        err.code === "PLAY_API_UNAVAILABLE",
    );
    assert.equal(netCalls, 3);
  });
});
