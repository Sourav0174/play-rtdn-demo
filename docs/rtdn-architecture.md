# RTDN Architecture & Setup (Phase 3)

> **Status:** The Pub/Sub RTDN processing logic (`handlePlayRtdn` / `processRtdnMessage`), idempotency store, and Google Play `subscriptionsv2.get` re-verification pipeline are **implemented and verified locally with mocked unit tests**. Cloud Pub/Sub topic wiring, Firebase project linking, Play Console setup, and live Google Play API calls have **not** been performed.

## End-to-End Flow

`Google Play -> Cloud Pub/Sub -> Firebase Cloud Function (handlePlayRtdn) -> Google Play Developer API (purchases.subscriptionsv2.get) -> Firestore`

```mermaid
sequenceDiagram
    participant Play as Google Play Billing
    participant PubSub as Cloud Pub/Sub
    participant Fn as handlePlayRtdn (Gen 2)
    participant API as Android Publisher API
    participant DB as Cloud Firestore

    Play->>PubSub: Publish base64 RTDN (messageId, purchaseToken, notificationType)
    PubSub->>Fn: onMessagePublished(topic: PLAY_RTDN_TOPIC)
    Fn->>Fn: Decode base64 JSON & validate packageName / SKU
    Fn->>DB: Transaction: claim rtdn_demo_events/{messageId} (PROCESSING)
    Fn->>DB: Lookup purchaseTokenMappings/{sha256(token)} -> userId
    alt Token unmapped
        Fn->>DB: Mark rtdn_demo_events/{messageId} = UNMAPPED_TOKEN
    else Token mapped to userId
        Fn->>API: purchases.subscriptionsv2.get(packageName, purchaseToken)
        API-->>Fn: Authoritative SubscriptionPurchaseV2
        Fn->>DB: Transaction: saveVerifiedSubscription (ownership & staleness checks)
        Fn->>DB: Mark rtdn_demo_events/{messageId} = PROCESSED
    end
```

## Why RTDN Is Only a Trigger

RTDN notifications only signal that *something* changed for a purchase token; they are **not** authoritative entitlement state:
1. RTDN deliveries can arrive **out of order**, be **duplicated** by Pub/Sub at-least-once delivery, or be **delayed**.
2. `notificationType` (such as `SUBSCRIPTION_CANCELED`, `SUBSCRIPTION_RENEWED`, or `SUBSCRIPTION_PURCHASED`) does not carry current expiry times, grace-period windows, or replacement/revocation context.
3. For example, a `SUBSCRIPTION_CANCELED` notification means auto-renew was turned off, while the user may still remain entitled until `lineItems[].expiryTime`.

Therefore, `handlePlayRtdn` uses `notificationType` solely for diagnostics/classification and always fetches the latest state from `purchases.subscriptionsv2.get` before running `mapSubscriptionPurchaseV2` and `FirestoreSubscriptionStore.saveVerifiedSubscription`.

## Idempotency, Concurrency & Retry Behavior

`FirestoreRtdnEventStore` (`functions/src/services/rtdnEventStore.ts`) tracks delivery state in `rtdn_demo_events/{messageId}`:
1. **Delivery deduplication:** `claimEvent` runs a Firestore transaction on `rtdn_demo_events/{messageId}`.
   - Terminal statuses (`PROCESSED`, `PROCESSED_TEST`, `UNMAPPED_TOKEN`, `IGNORED_*`, `FAILED_PERMANENT`) cause duplicate deliveries to exit immediately (`DUPLICATE_SKIPPED`).
   - An active `PROCESSING` lease (`leaseExpiresAtMs > nowMs`, 120s default vs. 60s `timeoutSeconds`) causes concurrent duplicate deliveries to exit immediately (`DUPLICATE_IN_FLIGHT`) without invoking Google Play APIs twice, and `finalizeEvent` verifies `activeClaimId` inside a Firestore transaction so an expired stale worker cannot overwrite a newer claim.
   - `PROCESSED` is written **only after** Google Play verification and Firestore entitlement persistence succeed.
2. **Transient vs. permanent failures:**
   - Transient failures (`PLAY_API_UNAVAILABLE`, Firestore transaction/network failures) mark the event `FAILED` and **re-throw** so Cloud Pub/Sub retries delivery (and `claimEvent` allows `FAILED` or expired-lease events to be re-claimed).
   - Permanent payload/validation issues (malformed base64/JSON, wrong `packageName`, disallowed `subscriptionId`, `404` `PURCHASE_NOT_FOUND`, `UNKNOWN_PRODUCT`) are recorded safely (`IGNORED_*` or `FAILED_PERMANENT`) and ACKed without infinite Pub/Sub retries.
3. **Stale & superseded protection:** Reusing `FirestoreSubscriptionStore.saveVerifiedSubscription` ensures old `linkedPurchaseToken` replacements, superseded tokens, and stale same-token expiries cannot overwrite newer entitlements.

## Unknown-Token Reconciliation Policy & Limitations

- RTDN payloads do not contain a Firebase UID. `handlePlayRtdn` resolves `userId` strictly from `purchaseTokenMappings/{sha256(purchaseToken)}`.
- If no mapping exists (for example, `SUBSCRIPTION_PURCHASED` RTDN arrives before the Flutter app completes `verifyPlayPurchase`), `handlePlayRtdn` **never** grants access or fabricates an ownership mapping. It records `status: "UNMAPPED_TOKEN"` with safe diagnostic metadata (`tokenHash`, `notificationType`, `notificationName`, `subscriptionId`, `eventTimeMillis`) and exits cleanly.
- **Reconciliation behavior:**
  - When the client subsequently calls `verifyPlayPurchase` or `restorePlaySubscription`, the backend claims ownership and fetches the latest state directly from Google Play.
  - If the client never calls the backend (e.g., app crash immediately after checkout), ops/reconciliation tooling can inspect `rtdn_demo_events` entries with `status == "UNMAPPED_TOKEN"`; automated backfill cannot assign a UID without an authenticated client claim or Play `obfuscatedExternalAccountId` (not yet enabled in this demo).

## Environment Configuration

Configure in `functions/.env` (for deployment) or `functions/.env.local` (for local emulators); never commit secrets:

- `PLAY_PACKAGE_NAME`: Android application package name (e.g. `com.sourav.playrtdndemo`).
- `PLAY_ALLOWED_PRODUCT_IDS`: Comma-separated SKU allowlist (e.g. `papertrade.pro.monthly,papertrade.pro.yearly`).
- `PLAY_GRANT_GRACE_PERIOD_ENTITLEMENT`: `true` or `false` (defaults to `true`).
- `PLAY_RTDN_TOPIC`: Pub/Sub topic name subscribed by `handlePlayRtdn` (defaults to `play-rtdn-notifications`).
- `FUNCTIONS_REGION`: Cloud Functions v2 region (defaults to `us-central1`).

## Local Testing Approach

- **Automated mocked unit tests (implemented & run locally):**
  ```bash
  cd functions
  npm run lint
  npm run build
  npm test
  ```
  `functions/test/rtdnService.test.ts` exercises `processRtdnMessage` against mocked `AndroidPublisherGateway` responses and `InMemoryTransactionalFirestore` without live Firebase or Play API calls.
- **Local Firebase Emulator Suite (not executed in this phase):**
  Build `functions/`, start `firebase emulators:start --project demo-play-rtdn`, and publish base64 RTDN payloads to the local Pub/Sub emulator topic (`play-rtdn-notifications`).

## Cloud Deployment Prerequisites (Not Yet Performed)

1. **Link Firebase / GCP project:** Run `firebase use <project-id>` and ensure Blaze billing is enabled for Gen 2 Functions and Cloud Pub/Sub.
2. **Create Pub/Sub topic & grant Play publisher access:**
   - Create topic matching `PLAY_RTDN_TOPIC` (e.g., `play-rtdn-notifications`) in Google Cloud Pub/Sub.
   - Grant `google-play-developer-notifications@system.gserviceaccount.com` the **Pub/Sub Publisher** (`roles/pubsub.publisher`) role on that topic.
   - Configure the topic resource name (`projects/<project-id>/topics/<topic>`) in **Google Play Console -> Monetization setup -> Real-time developer notifications**.
3. **Google Play Developer API permissions:**
   - Enable the **Google Play Android Developer API** (`androidpublisher.googleapis.com`) in Google Cloud.
   - Grant the Cloud Functions runtime service account **View financial data, orders, and cancellation survey responses** (and **Manage orders and subscriptions** for acknowledgement) in **Google Play Console -> Users and permissions**.
4. **Deploy:** Deploy Functions and Firestore rules (`firebase deploy --only functions,firestore:rules`) only after configuring the above.
