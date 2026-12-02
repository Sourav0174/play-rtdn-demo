# Architecture Notes (Phase 2: Server-Side Play Verification)

## Overview

`play-rtdn-demo` separates client UI state from server-side Google Play verification:

1. **Flutter Client (`app/`)**:
   - Uses Riverpod (`flutter_riverpod`) to expose `SubscriptionState` from `SubscriptionNotifier`.
   - Reads entitlement status from Firestore (`subscriptions/{uid}`) when Firebase is configured, or runs in offline demo mode when no cloud project is linked.
   - Billing purchase UI is not wired yet.

2. **Firebase Functions v2 (`functions/`)**:
   - `verifyPlayPurchase` (`onCall`): Authenticated callable that validates `productId` and `purchaseToken`, queries `purchases.subscriptionsv2.get` with the server-configured `packageName`, maps the authoritative Play state & line-item expiry, claims token ownership in a Firestore transaction, and handles Play acknowledgement separately.
   - `restorePlaySubscription` (`onCall`): Authenticated callable sharing the same authoritative verification pipeline.
   - `handlePlayRtdn` (`onMessagePublished`): Second-generation Pub/Sub RTDN handler (`functions/src/services/rtdnService.ts`) that validates the payload, deduplicates via `rtdn_demo_events/{messageId}`, resolves ownership via `purchaseTokenMappings/{tokenHash}`, re-verifies state via `purchases.subscriptionsv2.get`, and updates `subscriptions/{uid}` through the shared transactional store. See [rtdn-architecture.md](rtdn-architecture.md).

## Firestore Data Model

- `subscriptions/{uid}`: Current server-verified subscription entitlement for Firebase user `uid`. Fields: `userId`, `packageName`, `productId`, `basePlanId`, `offerId`, `status`, `playSubscriptionState`, `entitled`, `autoRenewing`, `expiryTimeMillis`, `acknowledgementState`, `acknowledgementResult`, `latestOrderId`, `tokenHash`, `isTestPurchase`, `verifiedAt`, `updatedAt`.
- `purchaseTokenMappings/{tokenHash}`: Token ownership index keyed by SHA-256 hex digest of `purchaseToken` (raw tokens are never stored as document IDs). Prevents another UID from claiming an already-owned purchase token.
- `rtdn_demo_events/{eventId}`: Backend-only event/audit collection reserved for RTDN processing.

## Entitlement & Acknowledgement Policy

- `ACTIVE`, `CANCELED`: Entitled only while the selected line item's `expiryTime` is in the future.
- `IN_GRACE_PERIOD`: Entitled when `PLAY_GRANT_GRACE_PERIOD_ENTITLEMENT=true` and `expiryTime` is in the future.
- `ON_HOLD`, `PAUSED`, `EXPIRED`, `PENDING`, `PENDING_PURCHASE_CANCELED`: Not entitled (`entitled: false`).
- Acknowledgement uses `purchases.subscriptions.acknowledge` only when `entitled === true` and `acknowledgementState !== "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"`. Acknowledgement errors are logged without exposing raw tokens, surfaced as `acknowledgement.state = "ACKNOWLEDGEMENT_FAILED"`, and do not invalidate a verified entitlement.
