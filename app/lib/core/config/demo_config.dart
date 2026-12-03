/// Configuration constants for the standalone Google Play subscription + RTDN demo.
///
/// Package and product identifiers are included solely as non-secret reference
/// values and can be overridden with `--dart-define` for local emulator testing.
class DemoConfig {
  const DemoConfig._();

  static const bool useFirebaseEmulator = bool.fromEnvironment(
    'USE_FIREBASE_EMULATOR',
    defaultValue: false,
  );

  static const String emulatorHost = String.fromEnvironment(
    'FIREBASE_EMULATOR_HOST',
    defaultValue: '10.0.2.2',
  );

  static const int authEmulatorPort = int.fromEnvironment(
    'FIREBASE_AUTH_EMULATOR_PORT',
    defaultValue: 9099,
  );

  static const int firestoreEmulatorPort = int.fromEnvironment(
    'FIRESTORE_EMULATOR_PORT',
    defaultValue: 8080,
  );

  static const int functionsEmulatorPort = int.fromEnvironment(
    'FIREBASE_FUNCTIONS_EMULATOR_PORT',
    defaultValue: 5001,
  );

  static const String functionsRegion = String.fromEnvironment(
    'FIREBASE_FUNCTIONS_REGION',
    defaultValue: 'us-central1',
  );

  static const String demoProjectId = String.fromEnvironment(
    'FIREBASE_PROJECT_ID',
    defaultValue: 'demo-play-rtdn',
  );

  /// Reference Android package name (matches backend configuration).
  static const String referencePackageName = 'com.sourav.playrtdndemo';

  /// Active Google Play subscription product IDs queried by the Flutter app.
  ///
  /// Additional Play Console SKUs can be added to [subscriptionProductIds]
  /// and [referenceProductIds] without changing billing or verification logic.
  static const String monthlyProductId = 'papertrade.pro.monthly';
  static const Set<String> subscriptionProductIds = <String>{monthlyProductId};
  static const List<String> referenceProductIds = <String>[monthlyProductId];
}
