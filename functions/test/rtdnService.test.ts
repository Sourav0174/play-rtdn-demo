import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CallableRequest } from "firebase-functions/v2/https";
import { androidpublisher_v3 } from "googleapis";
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
            if (attempt === 1) {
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

    const gateway = new GoogleAndroidPublisherGateway(mockClient);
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

    const gateway = new GoogleAndroidPublisherGateway(mockClient);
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
      new GoogleAndroidPublisherGateway({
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
      } as unknown as androidpublisher_v3.Androidpublisher);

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
});
