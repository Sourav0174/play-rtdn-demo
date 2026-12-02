# Play RTDN Demo

Standalone Google Play Subscription + Real-Time Developer Notifications (RTDN) demonstration using Flutter, Riverpod, Firebase Authentication, Cloud Firestore, Google Play Billing (`in_app_purchase`), and second-generation Firebase Cloud Functions (TypeScript).

## Screenshots

| Account, Entitlement & Available Plan | Subscription Offer & Firebase Config |
| --- | --- |
| ![Play RTDN Demo — Account, Subscription Entitlement, and Available Monthly Subscription](docs/screenshots/1.png) | ![Play RTDN Demo — Available Subscriptions and Firebase & Package Config](docs/screenshots/2.png) |

## Prerequisites

- **Flutter** (`3.47.x`) & **Dart** (`3.13.x`)
- **Node.js** (`24.x`) & **npm** (`11.x`)
- **Firebase CLI** (`firebase-tools`)
- **Java JDK** (`21.x`) for local Firebase Emulator Suite (Firestore & Pub/Sub emulators)

## Folder Structure

```text
play-rtdn-demo/
├── app/
│   └── lib/
│       ├── core/
│       │   ├── config/          # Package ID, configured SKUs, emulator & region flags
│       │   └── firebase/        # Firebase + Emulator bootstrap
│       ├── features/
│       │   ├── auth/            # Firebase Auth service, Riverpod state, login/register UI
│       │   └── subscriptions/
│       │       ├── data/        # PlayBillingService, Callable/Firestore datasource, repository
│       │       ├── domain/      # SubscriptionProduct, SubscriptionState, verification models
│       │       └── presentation/# SubscriptionNotifier & HomeScreen
│       ├── firebase_options.dart
│       └── main.dart
├── functions/
│   └── src/
│       ├── config/              # Env-driven Play package, SKUs, topic, region
│       ├── types/               # Request, response, RTDN, entitlement types
│       ├── services/            # Admin SDK, Android Publisher v3 (ADC), stores & mappers
│       ├── handlers/            # v2 onCall & Pub/Sub entry points
│       └── index.ts             # Global v2 options (region, maxInstances, serviceAccount) & exports
├── docs/
│   ├── screenshots/             # App screenshots
│   ├── architecture.md          # High-level architecture overview
│   └── rtdn-architecture.md     # RTDN flow, idempotency, and cloud setup guide
├── firebase.json                # Functions (nodejs24), Firestore, and Emulator Suite config
├── firestore.rules              # Owner-read-only entitlement rules
├── firestore.indexes.json
├── .gitignore
└── README.md
```

## Setup & Local Verification

### 1. Flutter App (`app/`)

```bash
cd app
flutter pub get
flutter analyze
flutter test
```

Run against the configured Firebase project:

```bash
cd app
flutter run
```

Run against the local Firebase Emulator Suite (Android emulator host `10.0.2.2` by default):

```bash
cd app
flutter run --dart-define=USE_FIREBASE_EMULATOR=true
```

### 2. Firebase Functions (`functions/`)

```bash
cd functions
npm install
npm run lint
npm run build
npm test
```

### 3. Firebase Emulator Suite (Local Testing)

```bash
cd functions && npm run build && cd ..
firebase emulators:start --project demo-play-rtdn
```

Configured emulator ports in `firebase.json`:
- Emulator UI: `4000`
- Auth: `9099`
- Functions: `5001`
- Firestore: `8080`
- Pub/Sub: `8085`

## Remaining Live Cloud / Console Steps

1. **Functions & Firestore Deployment**: Deploy `functions` and `firestore:rules` after ensuring Blaze billing, required GCP APIs (`androidpublisher.googleapis.com`, Cloud Functions/Run/Pub/Sub), and IAM bindings for `play-billing-verifier@play-rtdn-demo-52b8a.iam.gserviceaccount.com` are configured.
2. **Play Console & RTDN Wiring**: Grant Play Console order/subscription permissions to the verifier service account and point Play Console RTDN notifications to the Cloud Pub/Sub topic (`play-rtdn-notifications`).
3. **End-to-End Live Purchase Verification**: Complete a live license-tester subscription purchase and verify `verifyPlayPurchase`, `restorePlaySubscription`, and Pub/Sub RTDN delivery end-to-end.
