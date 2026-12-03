# Play RTDN Demo

Standalone Google Play Subscription + Real-Time Developer Notifications (RTDN) demonstration using Flutter, Riverpod, Firebase Authentication, Cloud Firestore, Google Play Billing (`in_app_purchase`), and second-generation Firebase Cloud Functions (TypeScript).

## Screenshots

| Account, Entitlement & Available Plan                                                                             | Subscription Offer & Firebase Config                                                              |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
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

## Live Demo Status

The standalone demo is deployed and has passed an end-to-end Google Play license-tester subscription test.

### Verified

- Firebase Authentication and Firestore integration.
- Server-side Google Play subscription verification using the Android Publisher API.
- Firestore entitlement updates with hashed purchase-token mappings.
- Purchase acknowledgement after successful verification.
- Backend subscription restoration implementation (not independently live-tested).
- Google Play RTDN delivery through Pub/Sub to the deployed Firebase Function.
- RTDN event processing with fresh Play verification and Firestore entitlement updates.
- Idempotent RTDN event handling.
- Dedicated runtime service account with scoped permissions.
- Release-signed Android App Bundle.

### Validation

- Backend: 40 automated tests passed.
- Flutter: 24 automated tests passed.
- `npm run lint`, `npm run build`, and `flutter analyze` completed successfully.
- Live license-tester purchase and RTDN processing confirmed.

**Scope note:** The live purchase used Google's license-tester environment. No real-money transaction or production customer subscription was tested.
