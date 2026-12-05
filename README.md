# Play RTDN Demo

Standalone Flutter + Firebase proof of concept (POC) demonstrating Google Play subscription integration with Firebase Authentication, server-side purchase verification, purchase acknowledgement, Cloud Firestore entitlements, and Real-Time Developer Notifications (RTDN).

> **Scope & Independence Notice:** This repository (`play-rtdn-demo`) is a standalone technical POC deployed to its own dedicated demo Firebase project (`play-rtdn-demo-52b8a`). It is **not** integrated into the separate **Deal Wale / BrokerControl** application and does not modify any Deal Wale production code, data, or configuration.

## Screenshots

| Account, Entitlement & Available Plan                                                                             | Subscription Offer & Firebase Config                                                              |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| ![Play RTDN Demo — Account, Subscription Entitlement, and Available Monthly Subscription](docs/screenshots/1.png) | ![Play RTDN Demo — Available Subscriptions and Firebase & Package Config](docs/screenshots/2.png) |

## Architecture

### System Overview

```text
Flutter App (Android / Firebase Auth)
   │
   ├──► Cloud Functions v2 Callables (us-central1, 90s timeout)
   │       ├── verifyPlayPurchase
   │       └── restorePlaySubscription
   │              │
   │              ▼
   │       Google Play Developer API (androidpublisher v3)
   │       - purchases.subscriptionsv2.get
   │       - purchases.subscriptions.acknowledge
   │              │
   │              ▼
   └──◄ Cloud Firestore (subscriptions/{uid} real-time listener)

Google Play Billing
   └──► Cloud Pub/Sub (topic: play-rtdn-notifications)
           └──► handlePlayRtdn (Gen 2, us-central1, 60s timeout, retry: true)
                   ├── Claim & lease lock: rtdn_demo_events/{messageId}
                   ├── Token lookup: purchaseTokenMappings/{sha256(token)}
                   ├── Re-verify state: purchases.subscriptionsv2.get
                   └── Transactional write: subscriptions/{uid} + finalize event
```

### Key Components & Configuration

- **Firebase Project:** `play-rtdn-demo-52b8a` (configured in [`.firebaserc`](.firebaserc) under the `demo` alias; Android/iOS config in [`app/lib/firebase_options.dart`](app/lib/firebase_options.dart)).
- **Deployment Region & Runtime:** `us-central1`, Node.js `24` (`gcfv2`), `maxInstances: 10`, runtime service account `play-billing-verifier@play-rtdn-demo-52b8a.iam.gserviceaccount.com` ([`functions/src/index.ts`](functions/src/index.ts)).
- **Flutter Client (`app/`):**
  - Uses Riverpod (`flutter_riverpod`) and Firebase Authentication (`AuthService`).
  - Integrates `in_app_purchase` for Google Play Billing (`com.sourav.playrtdndemo`) and `cloud_functions` (`HttpsCallableOptions(timeout: Duration(seconds: 90))` in [`subscription_backend_datasource.dart`](app/lib/features/subscriptions/data/subscription_backend_datasource.dart)).
  - Observes `subscriptions/{uid}` in Cloud Firestore to derive membership tier (`Free` / `Pro`).
- **Cloud Functions (`functions/`):**
  - `verifyPlayPurchase` (`onCall`, `90s` timeout): Verifies a new Play subscription purchase token, claims token ownership, persists entitlement, and acknowledges unacknowledged entitled purchases.
  - `restorePlaySubscription` (`onCall`, `90s` timeout): Re-verifies a restored purchase token (resolving the authoritative SKU from Google Play when `productId` is omitted) and updates Firestore entitlement.
  - `handlePlayRtdn` (`onMessagePublished`, topic `play-rtdn-notifications`, `60s` timeout, `retry: true`): Processes Pub/Sub RTDN events, deduplicates/fences concurrent deliveries, re-verifies live state via `purchases.subscriptionsv2.get`, and updates `subscriptions/{uid}`.
- **Cloud Firestore Collections & Security Rules ([`firestore.rules`](firestore.rules)):**
  - `subscriptions/{uid}`: Owner `get`-only reads (`request.auth.uid == uid`); collection listing and all client writes are denied.
  - `purchaseTokenMappings/{tokenHash}`: Backend-only SHA-256 purchase-token hash to Firebase UID index (prevents cross-account token hijacking and tracks `supersededByTokenHash`); all client reads and writes are denied.
  - `rtdn_demo_events/{messageId}`: Backend-only RTDN processing, lease, retry, and audit records; all client reads and writes are denied.

## Subscription Purchase & Restoration Flows

### Supported Product IDs

- **Backend SKU allowlist (`PLAY_ALLOWED_PRODUCT_IDS` defaults in [`playConfig.ts`](functions/src/config/playConfig.ts)):**
  - `papertrade.pro.monthly`
  - `papertrade.pro.yearly`
- **Flutter client SKU query ([`demo_config.dart`](app/lib/core/config/demo_config.dart)):** `papertrade.pro.monthly`.

### Purchase Verification Flow

1. User signs in with Firebase Authentication.
2. User initiates a Google Play test subscription in the Flutter app (`in_app_purchase`).
3. On purchase update, Flutter invokes `verifyPlayPurchase` with `{ productId, purchaseToken }` (without completing the local Play purchase yet).
4. The backend validates Firebase Auth, `productId` allowlist, and `purchaseToken` format, then queries Google Play `purchases.subscriptionsv2.get`.
5. `mapSubscriptionPurchaseV2` maps Play's authoritative state and selected line item into entitlement state (`ACTIVE` / `CANCELED` entitled while `expiryTime > now`; `IN_GRACE_PERIOD` entitled when `PLAY_GRANT_GRACE_PERIOD_ENTITLEMENT=true` and unexpired; `ON_HOLD`, `PAUSED`, `EXPIRED`, `PENDING`, `PENDING_PURCHASE_CANCELED` not entitled).
6. `FirestoreSubscriptionStore.saveVerifiedSubscription` runs a Firestore transaction to enforce single-owner mapping (`purchaseTokenMappings/{tokenHash}`), handle `linkedPurchaseToken` replacements, reject stale updates, and persist `subscriptions/{uid}`.
7. If `entitled === true` and Play reports `acknowledgementState !== "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"`, the backend calls `purchases.subscriptions.acknowledge` and records the outcome (`ACKNOWLEDGED` or `ACKNOWLEDGEMENT_FAILED`, preserving the already-verified entitlement if acknowledgement fails).
8. Flutter completes the local Play billing purchase (`completePurchase`) only after backend verification succeeds, and updates UI membership status (`Pro` / `Free`) from the Firestore `subscriptions/{uid}` snapshot stream.

### Subscription Restoration Flow

1. User taps **Restore Purchases** (`triggerRestore()`), prompting `in_app_purchase` to emit existing Play purchases.
2. For each unique restored `purchaseToken`, Flutter calls `restorePlaySubscription` omitting `productId` so the backend resolves the authoritative SKU from Google Play `purchases.subscriptionsv2.get`.
3. `saveVerifiedSubscription` checks token ownership and staleness/superseded rules, updates `subscriptions/{uid}` if authoritative, and Flutter updates the UI from the verification result and Firestore stream.

## RTDN Processing

`handlePlayRtdn` ([`rtdnPubSubHandler.ts`](functions/src/handlers/rtdnPubSubHandler.ts)) treats RTDN notifications strictly as triggers rather than authoritative state:

1. **Pub/Sub Delivery & Validation ([`rtdnService.ts`](functions/src/services/rtdnService.ts)):**
   - Decodes the base64 JSON payload, validates `packageName` against `PLAY_PACKAGE_NAME`, handles Play `testNotification` messages (`PROCESSED_TEST`), validates `subscriptionId` against `PLAY_ALLOWED_PRODUCT_IDS` when present, and validates `purchaseToken` format before computing its SHA-256 `tokenHash`.
2. **Transactional Event Claiming & Deduplication ([`rtdnEventStore.ts`](functions/src/services/rtdnEventStore.ts)):**
   - `claimEvent` runs a Firestore transaction on `rtdn_demo_events/{messageId}`:
     - Terminal statuses (`PROCESSED`, `PROCESSED_TEST`, `UNMAPPED_TOKEN`, `IGNORED_WRONG_PACKAGE`, `IGNORED_MALFORMED`, `IGNORED_UNKNOWN_PRODUCT`, `FAILED_PERMANENT`) exit immediately as `DUPLICATE_SKIPPED` (`applied: false`).
     - An unexpired `PROCESSING` lease (`leaseExpiresAtMs = nowMs + 120_000`, strictly longer than the `60s` function timeout) returns `DUPLICATE_IN_FLIGHT`.
     - `handlePlayRtdnEvent` throws on `DUPLICATE_IN_FLIGHT` so Pub/Sub NACKs and retries instead of dropping a message if an active worker crashes or times out before releasing its lease.
   - Non-terminal `"FAILED"` events or expired `"PROCESSING"` leases can be re-claimed with an incremented `attemptCount` and a fresh `activeClaimId` UUID.
3. **Token Ownership Lookup:**
   - Resolves `userId` from `purchaseTokenMappings/{tokenHash}`. If unmapped, marks `UNMAPPED_TOKEN` (terminal) without granting entitlement or inventing an ownership record.
4. **Google Play Re-Verification & Claim Fencing:**
   - Fetches authoritative state from `purchases.subscriptionsv2.get` and maps it through `mapSubscriptionPurchaseV2`.
   - `saveVerifiedSubscription` receives `claimFence: { eventId: messageId, claimId }` and checks `rtdn_demo_events/{messageId}` **inside the same Firestore transaction** before writing `purchaseTokenMappings` or `subscriptions/{uid}`. If another worker superseded the lease, persistence is aborted (`STALE_CLAIM_IGNORED`).
   - `finalizeEvent` also verifies `status === "PROCESSING" && activeClaimId === claimId` transactionally before setting `PROCESSED`.
5. **Failures, Retries & Retry Exhaustion:**
   - Permanent rejections (`PURCHASE_NOT_FOUND`, `INVALID_PLAY_REQUEST`, `INVALID_PLAY_RESPONSE`, `UNKNOWN_PRODUCT`, `PRODUCT_MISMATCH`, `TOKEN_OWNERSHIP_CONFLICT`, `SUPERSEDED_PURCHASE_TOKEN`) finalize as `FAILED_PERMANENT` and ACK without retry.
   - Transient failures (`PLAY_API_UNAVAILABLE`, `PLAY_API_AUTH_ERROR`, Firestore/unexpected errors) increment towards `maxAttempts` (`PLAY_MAX_RTDN_ATTEMPTS`, default `10`):
     - While `attemptCount < maxAttempts`: marks `status: "FAILED"` and re-throws so Pub/Sub (`retry: true`) redelivers.
     - When `attemptCount >= maxAttempts`: marks `status: "FAILED_PERMANENT"` (`errorCode: "MAX_RETRIES_EXCEEDED"`) and returns without throwing so Pub/Sub ACKs and terminates poison-pill retries.

## Reliability & Error Handling

- **Google Play API Timeouts ([`androidPublisherService.ts`](functions/src/services/androidPublisherService.ts)):**
  - `GoogleAndroidPublisherGateway` enforces a `10_000ms` per-attempt timeout (`executeWithTimeout` using `AbortController` + `timeout` option with `clearTimeout` in `finally`) and disables `gaxios`'s implicit retries (`retry: false`).
- **Bounded In-Process Retries & Backoff:**
  - `subscriptionsv2.get` and `subscriptions.acknowledge` retry up to `maxRetries = 2` (3 total attempts) with jittered exponential backoff (`250ms` base delay, `2_000ms` cap; `~30.75s` worst-case single call).
- **Transient vs. Permanent Error Classification:**
  - `404`, `410` → `PURCHASE_NOT_FOUND` (permanent, 0 in-process retries).
  - `400` and other non-retryable `4xx` (`422`, `409`, etc.) → `INVALID_PLAY_REQUEST` (permanent, 0 in-process retries).
  - `401`, `403` → `PLAY_API_AUTH_ERROR` (0 in-process retries; retryable via Pub/Sub up to `maxAttempts`, mapped to `internal` on callables).
  - `408`, `429`, `5xx`, `REQUEST_TIMEOUT`, and network errors (`ECONNRESET`, etc.) → `PLAY_API_UNAVAILABLE` (in-process + Pub/Sub retries, mapped to `unavailable` on callables).
- **Revocation & Same-Token Staleness Protection ([`subscriptionStore.ts`](functions/src/services/subscriptionStore.ts)):**
  - `isIncomingStaleForSameToken` allows incoming `EXPIRED` and `PENDING_PURCHASE_CANCELED` transitions even when Play shortens `expiryTimeMillis` (e.g., `SUBSCRIPTION_REVOKED` / refund), blocks delayed non-terminal updates from re-enabling an already-`EXPIRED` token, and rejects older cycles with earlier `expiryTimeMillis` for non-terminal states.
- **Token Protection & Sanitized Errors:**
  - Raw purchase tokens are hashed with SHA-256 (`hashPurchaseToken`) and are never stored in Firestore or logged in normal flows.
  - `GoogleAndroidPublisherGateway` logs only `{ packageName, errorCode }` (`HTTP_<status>` or error code), and `sanitizeErrorMessage` redacts any occurrence of `rawToken` and caps stored error text at 500 characters in `rtdn_demo_events`.

## Firebase Deployment Status

### Confirmed from Deployed Firebase Function Metadata

Verified via `firebase functions:list --project play-rtdn-demo-52b8a --non-interactive --json` (read-only):

| Function | Trigger / Type | Generation & Runtime | Region | Configured Timeout | Service Account | State / Trigger Metadata |
| --- | --- | --- | --- | --- | --- | --- |
| `verifyPlayPurchase` | HTTPS `onCall` | Gen 2 (`gcfv2`), `nodejs24` | `us-central1` | `90s` | `play-billing-verifier@play-rtdn-demo-52b8a.iam.gserviceaccount.com` | `ACTIVE` |
| `restorePlaySubscription` | HTTPS `onCall` | Gen 2 (`gcfv2`), `nodejs24` | `us-central1` | `90s` | `play-billing-verifier@play-rtdn-demo-52b8a.iam.gserviceaccount.com` | `ACTIVE` |
| `handlePlayRtdn` | Pub/Sub `onMessagePublished` | Gen 2 (`gcfv2`), `nodejs24` | `us-central1` | `60s` | `play-billing-verifier@play-rtdn-demo-52b8a.iam.gserviceaccount.com` | `ACTIVE`, topic `projects/play-rtdn-demo-52b8a/topics/play-rtdn-notifications`, `eventTrigger.retry: true` |

- **Firestore Indexes:** [`firestore.indexes.json`](firestore.indexes.json) is empty (`indexes: []`); all queries use direct document lookups and require no composite indexes.

### Confirmed Only in Local Source

- Internal backend reliability behavior (`GoogleAndroidPublisherGateway` `10_000ms` timeout & bounded backoff retries, `PLAY_MAX_RTDN_ATTEMPTS=10` retry cap, `DUPLICATE_IN_FLIGHT` NACK, atomic `claimFence`, `isIncomingStaleForSameToken` revocation fix, and error sanitization) is verified from the local TypeScript source and mocked unit tests.
- Flutter `90s` `HttpsCallableOptions` timeout in [`subscription_backend_datasource.dart`](app/lib/features/subscriptions/data/subscription_backend_datasource.dart) is verified in local Dart source and unit tests; any previously uploaded closed-testing Android AAB may still contain the prior `60s` client timeout until a new release AAB is built and uploaded.

### Requires Independent Verification in Google Cloud / Play Console

- Underlying Eventarc / Cloud Pub/Sub subscription retry, backoff, and Dead-Letter Topic (DLQ) settings in Google Cloud Console (`firebase functions:list` confirms `eventTrigger.retry: true` in the Firebase function metadata, while `gcloud` is not installed locally to inspect the underlying Pub/Sub subscription directly).
- Pub/Sub topic publisher IAM binding (`google-play-developer-notifications@system.gserviceaccount.com` holding `roles/pubsub.publisher` on `projects/play-rtdn-demo-52b8a/topics/play-rtdn-notifications`).
- Runtime service account GCP IAM (`roles/datastore.user`) and Play Console permissions (**View financial data, orders, and cancellation survey responses** and **Manage orders and subscriptions**) for `play-billing-verifier@play-rtdn-demo-52b8a.iam.gserviceaccount.com` (see [`docs/rtdn-architecture.md`](docs/rtdn-architecture.md)).
- Which Android release AAB `versionCode` is currently active in Play Console closed testing.

## Closed Testing Instructions

> **Opt-in / Install Link:** No Play Console closed-testing opt-in URL is stored in this repository. Obtain the closed-testing opt-in link directly from the project maintainer.

1. **Join Closed Testing & Install:**
   - Open the Play Console closed-testing opt-in link while signed into the invited Google account on your Android test device and accept the tester invitation.
   - Install (or update) **Play RTDN Demo** (`com.sourav.playrtdndemo`) from the Google Play link shown after opting in.
2. **License Tester Requirement:**
   - Ensure the Google Play account on the test device is added under **Play Console → Setup → License testing** so subscription checkouts use test payment instruments (test card, always approves / declines) with no real-money charge.
3. **Run a Test Subscription Purchase:**
   - Launch the app and sign in (or register) with Firebase Authentication.
   - Tap the `papertrade.pro.monthly` subscription plan and complete the Google Play test checkout sheet.
   - Observe the verification lifecycle update in the UI and confirm the entitlement switches to `Pro` (`ACTIVE`) backed by Firestore `subscriptions/{uid}`.
   - Optionally test **Restore Purchases** or cancel/revoke the test subscription in Google Play / Play Console to observe RTDN-driven updates.

## Setup & Local Verification

### Prerequisites

- **Flutter** (`3.47.x`) & **Dart** (`3.13.x`)
- **Node.js** (`24.x`) & **npm** (`11.x`)
- **Firebase CLI** (`firebase-tools`)
- **Java JDK** (`21.x`) for local Firebase Emulator Suite

### Folder Structure

```text
play-rtdn-demo/
├── app/                         # Flutter app (Riverpod, Auth, Play Billing, Firestore, Callables)
├── functions/                   # Firebase Cloud Functions v2 (TypeScript) + unit tests
├── docs/                        # Architecture notes & screenshots
├── firebase.json                # Functions (nodejs24), Firestore, and Emulator Suite config
├── firestore.rules              # Owner-read-only subscriptions; backend-only mappings & RTDN events
├── firestore.indexes.json
└── README.md
```

### Local Commands (Run from Repository Root)

- **Backend (`functions/`):**

```bash
npm --prefix functions install
npm --prefix functions run lint
npm --prefix functions run build
npm --prefix functions test
```

- **Flutter (`app/`):**

```bash
cd app
flutter pub get
flutter analyze
flutter test
```

- **Run Flutter app against the configured Firebase project (`play-rtdn-demo-52b8a`):**

```bash
cd app
flutter run
```

- **Run against the local Firebase Emulator Suite (Android emulator host `10.0.2.2` by default):**

  Uses synthetic local project ID `demo-play-rtdn` (matching `DemoConfig.demoProjectId` in [`demo_config.dart`](app/lib/core/config/demo_config.dart) and `singleProjectMode: true` in [`firebase.json`](firebase.json)), keeping emulator data isolated from `play-rtdn-demo-52b8a`.

  Terminal 1 (from repository root):

  ```bash
  npm --prefix functions run build
  firebase emulators:start --project demo-play-rtdn
  ```

  Terminal 2 (from repository root):

  ```bash
  cd app
  flutter run --dart-define=USE_FIREBASE_EMULATOR=true
  ```

Configured emulator ports in [`firebase.json`](firebase.json):

- Emulator UI: `4000`
- Auth: `9099`
- Functions: `5001`
- Firestore: `8080`
- Pub/Sub: `8085`

## Testing & Verification

### Automated Verification (Current Repository State)

- **Backend (`functions/`):**
  - `npm --prefix functions run lint`: Passed (exit code `0`).
  - `npm --prefix functions run build`: Passed (exit code `0`).
  - `npm --prefix functions test`: **48 / 48 tests passed** across 3 suites (`processRtdnMessage`: 23, `mapSubscriptionPurchaseV2`: 8, `verifySubscriptionPurchase`: 17; `0` failed, `0` skipped).
  - All backend tests run against `InMemoryTransactionalFirestore` ([`mockFirestore.ts`](functions/test/helpers/mockFirestore.ts)) and mocked Google Play API / `AndroidPublisherGateway` doubles.
- **Flutter (`app/`):**
  - `flutter analyze app`: Passed (`No issues found!`).
  - `flutter test` (run from `app/` with `NO_PROXY=127.0.0.1,localhost` in proxied shells): **27 / 27 tests passed** across 5 suites (`subscription_provider_test.dart`, `widget_test.dart`, `auth_test.dart`, `play_billing_service_test.dart`, `subscription_backend_datasource_test.dart`) using fake billing, auth, and `FirebaseFunctions` doubles.

### Live Google Play / Firebase Verification Scope

- An earlier live license-tester purchase and RTDN delivery passed end-to-end on `play-rtdn-demo-52b8a` (with no real-money transaction).
- **Important distinction:** The recently added RTDN reliability fixes (`retry: true`, `DUPLICATE_IN_FLIGHT` NACK, `claimFence`, `maxAttempts`, `GoogleAndroidPublisherGateway` timeouts/retries/error classification, `isIncomingStaleForSameToken` revocation fix, and `90s` timeouts) have been verified through **automated mocked unit tests only** — no Firebase Emulator Suite integration tests, live failure-injection tests, or post-update live Play/RTDN end-to-end runs have been executed.

## Known Limitations

- **Mocked test doubles only:** Automated suites do not run against the Firebase Emulator Suite (`Firestore` / `Pub/Sub` emulators) or live Google Play Developer API endpoints; no live failure-injection testing has been performed.
- **Unverified external Cloud/Play settings:** Pub/Sub topic IAM bindings (`google-play-developer-notifications@system.gserviceaccount.com`), Eventarc Pub/Sub subscription DLQ/backoff settings, and Play Console service-account permissions could not be independently inspected locally (`gcloud` not installed) and require verification in GCP / Play Console.
- **Closed-testing AAB client timeout:** While `app/` source now sets a `90s` `HttpsCallableOptions` timeout, any previously uploaded closed-testing Android AAB still uses the prior `60s` client timeout until a new release AAB (with an incremented `versionCode` in [`app/pubspec.yaml`](app/pubspec.yaml)) is built and uploaded.
- **Same-expiry concurrent non-terminal updates:** Google Play `subscriptionsv2.get` provides no monotonic state version field, so concurrent non-terminal updates for the same token with identical `expiryTimeMillis` follow Firestore transaction commit order (last-writer-wins).
- **Unmapped RTDN & RTDN acknowledgement:** `UNMAPPED_TOKEN` RTDN deliveries are recorded as terminal (`DUPLICATE_SKIPPED` on redelivery) and rely on client `verifyPlayPurchase` / `restorePlaySubscription` calls for initial UID ownership binding; `handlePlayRtdn` does not perform `purchases.subscriptions.acknowledge` independently of the callable endpoints.
- **POC scope:** Intended as a standalone technical proof of concept; not yet integrated into Deal Wale / BrokerControl.

## Client Review Guide

A reviewer can evaluate this POC across two layers:

1. **Live Closed-Testing & Firebase Console Check (against `play-rtdn-demo-52b8a`):**
   - **Test Purchase & Verification:** Sign in on the closed-testing Android app, purchase `papertrade.pro.monthly` with a license-tester account, and confirm `subscriptions/{uid}` is populated and `purchaseTokenMappings/{tokenHash}` stores only the SHA-256 hash.
   - **Acknowledgement & Entitlement:** Confirm `acknowledgementResult: "ACKNOWLEDGED"` and `entitled: true` in `subscriptions/{uid}` and `Pro` status in the app UI.
   - **RTDN Processing:** Trigger/wait for a subscription renewal, cancellation, or Play Console test notification and inspect Cloud Functions logs + `rtdn_demo_events/{messageId}` in Firestore.
2. **Automated Reliability Verification (local `functions/` & `app/` suites):**
   - Run `npm --prefix functions test` to verify duplicate `messageId` skipping, `DUPLICATE_IN_FLIGHT` NACK + crashed-worker lease recovery, atomic `claimFence`, `maxAttempts` `FAILED_PERMANENT` capping, `GoogleAndroidPublisherGateway` timeouts/exponential backoff/`4xx`/`5xx` classification, and `SUBSCRIPTION_REVOKED` shortened-expiry handling.
   - Run `flutter test` in `app/` to verify `90s` callable timeout options, purchase-before-complete ordering, and restore flows.
