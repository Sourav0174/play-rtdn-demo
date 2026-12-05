import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:play_rtdn_demo/core/config/demo_config.dart';
import 'package:play_rtdn_demo/core/firebase/firebase_bootstrap.dart';
import 'package:play_rtdn_demo/features/auth/data/auth_service.dart';
import 'package:play_rtdn_demo/features/auth/presentation/auth_provider.dart';
import 'package:play_rtdn_demo/features/subscriptions/data/play_billing_service.dart';
import 'package:play_rtdn_demo/features/subscriptions/data/subscription_backend_datasource.dart';
import 'package:play_rtdn_demo/features/subscriptions/domain/subscription_product.dart';
import 'package:play_rtdn_demo/features/subscriptions/domain/subscription_state.dart';
import 'package:play_rtdn_demo/features/subscriptions/domain/subscription_verification.dart';
import 'package:play_rtdn_demo/features/subscriptions/presentation/subscription_provider.dart';

class FakePlayBillingService implements PlayBillingService {
  final StreamController<List<BillingPurchaseUpdate>> _controller =
      StreamController<List<BillingPurchaseUpdate>>.broadcast();

  BillingProductLoadResult productLoadResult = const BillingProductLoadResult(
    isAvailable: true,
    products: <SubscriptionProduct>[
      SubscriptionProduct(
        id: DemoConfig.monthlyProductId,
        title: 'Pro Monthly',
        description: 'Monthly access',
        price: '\$4.99',
        rawPrice: 4.99,
        currencyCode: 'USD',
      ),
    ],
  );

  bool startPurchaseResult = true;
  final List<Set<String>> requestedProductIdSets = <Set<String>>[];
  final List<String> startedProductIds = <String>[];
  final List<String> completedPurchaseIds = <String>[];
  final List<String> callLog = <String>[];
  int restoreCallCount = 0;
  Object? restoreError;

  @override
  Stream<List<BillingPurchaseUpdate>> get purchaseUpdates => _controller.stream;

  void emitPurchases(List<BillingPurchaseUpdate> updates) {
    _controller.add(updates);
  }

  @override
  Future<BillingProductLoadResult> loadProducts(Set<String> productIds) async {
    requestedProductIdSets.add(Set<String>.unmodifiable(productIds));
    return productLoadResult;
  }

  @override
  Future<bool> purchaseSubscription(String productId) async {
    startedProductIds.add(productId);
    return startPurchaseResult;
  }

  @override
  Future<void> restorePurchases() async {
    restoreCallCount++;
    if (restoreError != null) {
      throw restoreError!;
    }
  }

  @override
  Future<void> completePurchase(BillingPurchaseUpdate purchase) async {
    callLog.add('complete:${purchase.purchaseId}');
    completedPurchaseIds.add(purchase.purchaseId);
  }

  @override
  void dispose() {
    _controller.close();
  }
}

class FakeSubscriptionBackendDataSource
    implements SubscriptionBackendDataSource {
  FakeSubscriptionBackendDataSource({
    this.isAvailable = true,
    this.currentUserId = 'uid-test-1',
    List<String>? sharedCallLog,
  }) : callLog = sharedCallLog ?? <String>[];

  @override
  final bool isAvailable;

  @override
  final String? currentUserId;

  final List<String> callLog;
  final StreamController<FirestoreEntitlementSnapshot?> _entitlementController =
      StreamController<FirestoreEntitlementSnapshot?>.broadcast();

  FirestoreEntitlementSnapshot? firestoreSnapshot;
  Object? fetchEntitlementError;
  int fetchEntitlementCallCount = 0;
  Future<FirestoreEntitlementSnapshot?> Function()? onFetchEntitlement;

  Future<ServerVerificationResult> Function({
    required String productId,
    required String purchaseToken,
  })?
  onVerifyPlayPurchase;

  Future<ServerVerificationResult> Function({
    required String purchaseToken,
    String? productId,
  })?
  onRestorePlaySubscription;

  final List<Map<String, String?>> verifyCalls = <Map<String, String?>>[];
  final List<Map<String, String?>> restoreCalls = <Map<String, String?>>[];

  void emitEntitlement(FirestoreEntitlementSnapshot? snapshot) {
    firestoreSnapshot = snapshot;
    _entitlementController.add(snapshot);
  }

  @override
  Future<FirestoreEntitlementSnapshot?> fetchEntitlement() async {
    fetchEntitlementCallCount += 1;
    if (onFetchEntitlement != null) {
      return onFetchEntitlement!();
    }
    if (fetchEntitlementError != null) {
      throw fetchEntitlementError!;
    }
    return firestoreSnapshot;
  }

  @override
  Stream<FirestoreEntitlementSnapshot?> watchEntitlement() =>
      _entitlementController.stream;

  @override
  Future<ServerVerificationResult> verifyPlayPurchase({
    required String productId,
    required String purchaseToken,
  }) async {
    callLog.add('verify:$productId');
    verifyCalls.add(<String, String?>{
      'productId': productId,
      'purchaseToken': purchaseToken,
    });
    if (onVerifyPlayPurchase != null) {
      return onVerifyPlayPurchase!(
        productId: productId,
        purchaseToken: purchaseToken,
      );
    }
    return ServerVerificationResult(
      action: 'verify',
      applied: true,
      packageName: DemoConfig.referencePackageName,
      productId: productId,
      status: SubscriptionStatus.active,
      entitled: true,
      autoRenewing: true,
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
      expiryTimeMillis: DateTime.utc(2027, 1, 15).millisecondsSinceEpoch,
    );
  }

  @override
  Future<ServerVerificationResult> restorePlaySubscription({
    required String purchaseToken,
    String? productId,
  }) async {
    callLog.add('restore:$purchaseToken');
    restoreCalls.add(<String, String?>{
      'purchaseToken': purchaseToken,
      'productId': productId,
    });
    if (onRestorePlaySubscription != null) {
      return onRestorePlaySubscription!(
        purchaseToken: purchaseToken,
        productId: productId,
      );
    }
    return ServerVerificationResult(
      action: 'restore',
      applied: true,
      packageName: DemoConfig.referencePackageName,
      productId: DemoConfig.monthlyProductId,
      status: SubscriptionStatus.active,
      entitled: true,
      autoRenewing: true,
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
      expiryTimeMillis: DateTime.utc(2027, 12, 1).millisecondsSinceEpoch,
    );
  }

  void dispose() {
    _entitlementController.close();
  }
}

class FakeAuthService implements AuthService {
  FakeAuthService({AuthUser? initialUser}) : _currentUser = initialUser;

  final StreamController<AuthUser?> _authController =
      StreamController<AuthUser?>.broadcast();
  AuthUser? _currentUser;

  AuthFailure? signInError;
  AuthFailure? registerError;
  AuthFailure? signOutError;
  final List<String> signedInEmails = <String>[];
  final List<String> registeredEmails = <String>[];
  int signOutCount = 0;

  @override
  AuthUser? get currentUser => _currentUser;

  @override
  Stream<AuthUser?> authStateChanges() async* {
    yield _currentUser;
    yield* _authController.stream;
  }

  void setSignedInUser(AuthUser? user) {
    _currentUser = user;
    _authController.add(user);
  }

  @override
  Future<AuthUser> signInWithEmailAndPassword({
    required String email,
    required String password,
  }) async {
    if (signInError != null) {
      throw signInError!;
    }
    signedInEmails.add(email.trim());
    final user = AuthUser(uid: 'uid-${email.trim()}', email: email.trim());
    setSignedInUser(user);
    return user;
  }

  @override
  Future<AuthUser> createUserWithEmailAndPassword({
    required String email,
    required String password,
  }) async {
    if (registerError != null) {
      throw registerError!;
    }
    registeredEmails.add(email.trim());
    final user = AuthUser(uid: 'uid-${email.trim()}', email: email.trim());
    setSignedInUser(user);
    return user;
  }

  @override
  Future<void> signOut() async {
    if (signOutError != null) {
      throw signOutError!;
    }
    signOutCount++;
    setSignedInUser(null);
  }

  void dispose() {
    _authController.close();
  }
}

ProviderContainer createTestContainer({
  required FakePlayBillingService billing,
  required FakeSubscriptionBackendDataSource backend,
  FakeAuthService? authService,
}) {
  final auth =
      authService ??
      FakeAuthService(
        initialUser: const AuthUser(
          uid: 'uid-test-1',
          email: 'tester@example.com',
        ),
      );
  return ProviderContainer(
    overrides: [
      firebaseBootstrapProvider.overrideWithValue(
        const FirebaseBootstrapState(
          isInitialized: true,
          usingEmulator: true,
          statusMessage: 'Test emulator mode',
        ),
      ),
      authServiceProvider.overrideWithValue(auth),
      playBillingServiceProvider.overrideWithValue(billing),
      subscriptionBackendProvider.overrideWithValue(backend),
    ],
  );
}

void main() {
  test('loads configured monthly subscription product only and handles unavailable store', () async {
    final billing = FakePlayBillingService();
    final backend = FakeSubscriptionBackendDataSource(
      sharedCallLog: billing.callLog,
    );
    final container = createTestContainer(billing: billing, backend: backend);
    addTearDown(() {
      container.dispose();
      backend.dispose();
    });

    await container.read(subscriptionProvider.notifier).loadProducts();
    var state = container.read(subscriptionProvider);
    expect(billing.requestedProductIdSets, <Set<String>>[
      <String>{DemoConfig.monthlyProductId},
    ]);
    expect(state.isBillingAvailable, isTrue);
    expect(state.isLoadingProducts, isFalse);
    expect(state.products.map((p) => p.id), <String>[
      DemoConfig.monthlyProductId,
    ]);
    expect(state.productsError, isNull);

    billing.productLoadResult = const BillingProductLoadResult(
      isAvailable: false,
      products: <SubscriptionProduct>[],
      errorMessage: 'Billing unavailable',
    );

    await container.read(subscriptionProvider.notifier).loadProducts();
    state = container.read(subscriptionProvider);
    expect(state.isBillingAvailable, isFalse);
    expect(state.products, isEmpty);
    expect(state.productsError, 'Billing unavailable');
  });

  test('verifies purchase stream success on server before completing purchase and prefers Firestore entitlement', () async {
    final billing = FakePlayBillingService();
    final backend = FakeSubscriptionBackendDataSource(
      sharedCallLog: billing.callLog,
    );
    final verificationCompleter = Completer<ServerVerificationResult>();
    backend.onVerifyPlayPurchase =
        ({required String productId, required String purchaseToken}) {
          return verificationCompleter.future;
        };

    final container = createTestContainer(billing: billing, backend: backend);
    addTearDown(() {
      container.dispose();
      backend.dispose();
    });

    // Attach listener so provider stays active and receives stream events.
    container.read(subscriptionProvider);

    billing.emitPurchases(<BillingPurchaseUpdate>[
      const BillingPurchaseUpdate(
        purchaseId: 'order-1',
        productId: DemoConfig.monthlyProductId,
        status: BillingPurchaseStatus.purchased,
        verificationToken: 'play_token_valid_123456',
        pendingCompletePurchase: true,
      ),
    ]);

    await Future<void>.delayed(Duration.zero);

    // While server verification is still pending, user MUST NOT be entitled and
    // completePurchase MUST NOT have been called yet.
    var state = container.read(subscriptionProvider);
    expect(state.verificationPhase, VerificationPhase.verifying);
    expect(state.isEntitled, isFalse);
    expect(state.tier, SubscriptionTier.free);
    expect(billing.completedPurchaseIds, isEmpty);

    backend.firestoreSnapshot = FirestoreEntitlementSnapshot(
      exists: true,
      userId: 'uid-test-1',
      productId: DemoConfig.monthlyProductId,
      basePlanId: 'monthly-base',
      status: SubscriptionStatus.active,
      entitled: true,
      autoRenewing: true,
      expiryTimeMillis: DateTime.utc(2027, 1, 15).millisecondsSinceEpoch,
    );

    verificationCompleter.complete(
      ServerVerificationResult(
        action: 'verify',
        applied: true,
        packageName: DemoConfig.referencePackageName,
        productId: DemoConfig.monthlyProductId,
        status: SubscriptionStatus.active,
        entitled: true,
        autoRenewing: true,
        acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
        expiryTimeMillis: DateTime.utc(2027, 1, 15).millisecondsSinceEpoch,
      ),
    );

    await Future<void>.delayed(const Duration(milliseconds: 10));

    state = container.read(subscriptionProvider);
    expect(state.verificationPhase, VerificationPhase.verifiedEntitled);
    expect(state.isEntitled, isTrue);
    expect(state.tier, SubscriptionTier.pro);
    expect(state.entitlementSource, EntitlementSource.firestore);
    expect(state.activeProductId, DemoConfig.monthlyProductId);
    expect(state.basePlanId, 'monthly-base');
    expect(billing.callLog, <String>[
      'verify:${DemoConfig.monthlyProductId}',
      'complete:order-1',
    ]);
  });

  test('handles purchase cancellation without calling verification or granting entitlement', () async {
    final billing = FakePlayBillingService();
    final backend = FakeSubscriptionBackendDataSource(
      sharedCallLog: billing.callLog,
    );
    final container = createTestContainer(billing: billing, backend: backend);
    addTearDown(() {
      container.dispose();
      backend.dispose();
    });

    container.read(subscriptionProvider);

    billing.emitPurchases(<BillingPurchaseUpdate>[
      const BillingPurchaseUpdate(
        purchaseId: 'order-cancel',
        productId: DemoConfig.monthlyProductId,
        status: BillingPurchaseStatus.canceled,
        verificationToken: '',
        pendingCompletePurchase: false,
      ),
    ]);

    await Future<void>.delayed(Duration.zero);

    final state = container.read(subscriptionProvider);
    expect(state.isEntitled, isFalse);
    expect(state.tier, SubscriptionTier.free);
    expect(state.verificationPhase, VerificationPhase.idle);
    expect(state.verificationMessage, 'Purchase canceled.');
    expect(backend.verifyCalls, isEmpty);
    expect(billing.completedPurchaseIds, isEmpty);
  });

  test(
    'handles Play billing purchase error without granting entitlement',
    () async {
      final billing = FakePlayBillingService();
      final backend = FakeSubscriptionBackendDataSource(
        sharedCallLog: billing.callLog,
      );
      final container = createTestContainer(billing: billing, backend: backend);
      addTearDown(() {
        container.dispose();
        backend.dispose();
      });

      container.read(subscriptionProvider);

      billing.emitPurchases(<BillingPurchaseUpdate>[
        const BillingPurchaseUpdate(
          purchaseId: 'order-err',
          productId: DemoConfig.monthlyProductId,
          status: BillingPurchaseStatus.error,
          verificationToken: '',
          pendingCompletePurchase: false,
          errorMessage: 'BillingResponse.itemAlreadyOwned',
        ),
      ]);

      await Future<void>.delayed(Duration.zero);

      final state = container.read(subscriptionProvider);
      expect(state.isEntitled, isFalse);
      expect(state.verificationPhase, VerificationPhase.failed);
      expect(state.errorMessage, 'BillingResponse.itemAlreadyOwned');
      expect(backend.verifyCalls, isEmpty);
    },
  );

  test('surfaces server verification failure and never completes or entitles purchase', () async {
    final billing = FakePlayBillingService();
    final backend = FakeSubscriptionBackendDataSource(
      sharedCallLog: billing.callLog,
    );
    backend.onVerifyPlayPurchase =
        ({required String productId, required String purchaseToken}) async {
          throw const SubscriptionBackendException(
            code: 'permission-denied',
            message: 'This purchase token is already associated with another account.',
          );
        };

    final container = createTestContainer(billing: billing, backend: backend);
    addTearDown(() {
      container.dispose();
      backend.dispose();
    });

    container.read(subscriptionProvider);

    billing.emitPurchases(<BillingPurchaseUpdate>[
      const BillingPurchaseUpdate(
        purchaseId: 'order-fail-verify',
        productId: DemoConfig.monthlyProductId,
        status: BillingPurchaseStatus.purchased,
        verificationToken: 'token_owned_by_other_user',
        pendingCompletePurchase: true,
      ),
    ]);

    await Future<void>.delayed(const Duration(milliseconds: 10));

    final state = container.read(subscriptionProvider);
    expect(state.isEntitled, isFalse);
    expect(state.tier, SubscriptionTier.free);
    expect(state.verificationPhase, VerificationPhase.failed);
    expect(
      state.errorMessage,
      'This purchase token is already associated with another account.',
    );
    expect(billing.completedPurchaseIds, isEmpty);
  });

  test('handles restore with no existing purchases', () async {
    final billing = FakePlayBillingService();
    final backend = FakeSubscriptionBackendDataSource(
      sharedCallLog: billing.callLog,
    );
    final container = createTestContainer(billing: billing, backend: backend);
    addTearDown(() {
      container.dispose();
      backend.dispose();
    });

    final notifier = container.read(subscriptionProvider.notifier);
    await notifier.restorePurchases();
    expect(
      container.read(subscriptionProvider).restorePhase,
      RestorePhase.restoring,
    );

    billing.emitPurchases(const <BillingPurchaseUpdate>[]);
    await Future<void>.delayed(Duration.zero);

    final state = container.read(subscriptionProvider);
    expect(billing.restoreCallCount, 1);
    expect(state.restorePhase, RestorePhase.empty);
    expect(state.restoredCount, 0);
    expect(state.isEntitled, isFalse);
    expect(backend.restoreCalls, isEmpty);
  });

  test(
    'restores existing purchase omitting productId so backend resolves SKU',
    () async {
      final billing = FakePlayBillingService();
      final backend = FakeSubscriptionBackendDataSource(
        sharedCallLog: billing.callLog,
      );
      final container = createTestContainer(billing: billing, backend: backend);
      addTearDown(() {
        container.dispose();
        backend.dispose();
      });

      final notifier = container.read(subscriptionProvider.notifier);
      await notifier.restorePurchases();

      billing.emitPurchases(<BillingPurchaseUpdate>[
        const BillingPurchaseUpdate(
          purchaseId: 'restore-1',
          productId: DemoConfig.monthlyProductId,
          status: BillingPurchaseStatus.restored,
          verificationToken: 'restore_token_monthly_12345',
          pendingCompletePurchase: false,
        ),
      ]);

      await Future<void>.delayed(const Duration(milliseconds: 10));

      final state = container.read(subscriptionProvider);
      expect(backend.restoreCalls.length, 1);
      expect(
        backend.restoreCalls.first['purchaseToken'],
        'restore_token_monthly_12345',
      );
      expect(backend.restoreCalls.first['productId'], isNull);
      expect(state.restorePhase, RestorePhase.restored);
      expect(state.restoredCount, 1);
      expect(state.isEntitled, isTrue);
      expect(state.tier, SubscriptionTier.pro);
      expect(state.activeProductId, DemoConfig.monthlyProductId);
    },
  );

  test('handles multiple restore records safely with deduplication and partial failure', () async {
    final billing = FakePlayBillingService();
    final backend = FakeSubscriptionBackendDataSource(
      sharedCallLog: billing.callLog,
    );
    backend.onRestorePlaySubscription =
        ({required String purchaseToken, String? productId}) async {
          if (purchaseToken == 'expired_or_invalid_token') {
            throw const SubscriptionBackendException(
              code: 'not-found',
              message: 'Old token not found.',
            );
          }
          return ServerVerificationResult(
            action: 'restore',
            applied: true,
            packageName: DemoConfig.referencePackageName,
            productId: DemoConfig.monthlyProductId,
            status: SubscriptionStatus.active,
            entitled: true,
            autoRenewing: true,
            acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
            expiryTimeMillis: DateTime.utc(2027, 12, 1).millisecondsSinceEpoch,
          );
        };

    final container = createTestContainer(billing: billing, backend: backend);
    addTearDown(() {
      container.dispose();
      backend.dispose();
    });

    final notifier = container.read(subscriptionProvider.notifier);
    await notifier.restorePurchases();

    billing.emitPurchases(<BillingPurchaseUpdate>[
      const BillingPurchaseUpdate(
        purchaseId: 'restore-old',
        productId: DemoConfig.monthlyProductId,
        status: BillingPurchaseStatus.restored,
        verificationToken: 'expired_or_invalid_token',
        pendingCompletePurchase: false,
      ),
      const BillingPurchaseUpdate(
        purchaseId: 'restore-valid-1',
        productId: DemoConfig.monthlyProductId,
        status: BillingPurchaseStatus.restored,
        verificationToken: 'valid_monthly_token_123',
        pendingCompletePurchase: false,
      ),
      // Duplicate token should be deduplicated.
      const BillingPurchaseUpdate(
        purchaseId: 'restore-valid-dup',
        productId: DemoConfig.monthlyProductId,
        status: BillingPurchaseStatus.restored,
        verificationToken: 'valid_monthly_token_123',
        pendingCompletePurchase: false,
      ),
    ]);

    await Future<void>.delayed(const Duration(milliseconds: 10));

    final state = container.read(subscriptionProvider);
    expect(backend.restoreCalls.length, 2);
    expect(state.restorePhase, RestorePhase.restored);
    expect(state.restoredCount, 1);
    expect(state.isEntitled, isTrue);
    expect(state.activeProductId, DemoConfig.monthlyProductId);
    expect(state.errorMessage, 'Old token not found.');
  });

  test(
    'tracks entitlement provider loading, Firestore updates, and error states',
    () async {
      final billing = FakePlayBillingService();
      final backend = FakeSubscriptionBackendDataSource(
        sharedCallLog: billing.callLog,
      );
      backend.fetchEntitlementError = null;
      backend.firestoreSnapshot = null;

      final container = createTestContainer(billing: billing, backend: backend);
      addTearDown(() {
        container.dispose();
        backend.dispose();
      });

      // Listen for loading transition.
      final observedLoading = <bool>[];
      container.listen(
        subscriptionProvider.select((s) => s.isLoading),
        (prev, next) => observedLoading.add(next),
      );

      backend.fetchEntitlementError = const SubscriptionBackendException(
        code: 'unavailable',
        message: 'Firestore offline',
      );
      await container.read(subscriptionProvider.notifier).refreshEntitlement();

      var state = container.read(subscriptionProvider);
      expect(observedLoading, containsAllInOrder(<bool>[true, false]));
      expect(state.errorMessage, 'Firestore offline');
      expect(state.isEntitled, isFalse);

      // Emit Firestore snapshot update via stream.
      backend.emitEntitlement(
        FirestoreEntitlementSnapshot(
          exists: true,
          userId: 'uid-test-1',
          productId: DemoConfig.monthlyProductId,
          basePlanId: 'monthly-base',
          status: SubscriptionStatus.canceled,
          entitled: true,
          autoRenewing: false,
          expiryTimeMillis: DateTime.utc(2027, 1, 1).millisecondsSinceEpoch,
        ),
      );
      await Future<void>.delayed(Duration.zero);

      state = container.read(subscriptionProvider);
      expect(state.entitlementSource, EntitlementSource.firestore);
      expect(state.status, SubscriptionStatus.canceled);
      expect(state.isEntitled, isTrue);
      expect(state.tier, SubscriptionTier.pro);
    },
  );

  test('marks verifiedNotEntitled when server verifies an expired or on-hold subscription', () async {
    final billing = FakePlayBillingService();
    final backend = FakeSubscriptionBackendDataSource(
      sharedCallLog: billing.callLog,
    );
    backend.onVerifyPlayPurchase =
        ({required String productId, required String purchaseToken}) async {
          return const ServerVerificationResult(
            action: 'verify',
            applied: true,
            packageName: DemoConfig.referencePackageName,
            productId: DemoConfig.monthlyProductId,
            status: SubscriptionStatus.onHold,
            entitled: false,
            autoRenewing: false,
            acknowledgementState: 'NOT_REQUIRED',
          );
        };

    final container = createTestContainer(billing: billing, backend: backend);
    addTearDown(() {
      container.dispose();
      backend.dispose();
    });

    container.read(subscriptionProvider);

    billing.emitPurchases(<BillingPurchaseUpdate>[
      const BillingPurchaseUpdate(
        purchaseId: 'order-hold',
        productId: DemoConfig.monthlyProductId,
        status: BillingPurchaseStatus.purchased,
        verificationToken: 'play_token_on_hold_12345',
        pendingCompletePurchase: false,
      ),
    ]);

    await Future<void>.delayed(const Duration(milliseconds: 10));

    final state = container.read(subscriptionProvider);
    expect(state.verificationPhase, VerificationPhase.verifiedNotEntitled);
    expect(state.status, SubscriptionStatus.onHold);
    expect(state.isEntitled, isFalse);
    expect(state.tier, SubscriptionTier.free);
  });

  test('blocks purchase and restore calls when user is unauthenticated', () async {
    final billing = FakePlayBillingService();
    final backend = FakeSubscriptionBackendDataSource(
      currentUserId: null,
      sharedCallLog: billing.callLog,
    );
    final auth = FakeAuthService(initialUser: null);
    final container = createTestContainer(
      billing: billing,
      backend: backend,
      authService: auth,
    );
    addTearDown(() {
      container.dispose();
      backend.dispose();
      auth.dispose();
    });

    final notifier = container.read(subscriptionProvider.notifier);
    await notifier.purchaseProduct(DemoConfig.monthlyProductId);

    var state = container.read(subscriptionProvider);
    expect(billing.startedProductIds, isEmpty);
    expect(state.verificationPhase, VerificationPhase.failed);
    expect(
      state.errorMessage,
      'Sign in with Firebase Authentication before purchasing a subscription.',
    );

    await notifier.restorePurchases();
    state = container.read(subscriptionProvider);
    expect(billing.restoreCallCount, 0);
    expect(state.restorePhase, RestorePhase.failed);
    expect(
      state.errorMessage,
      'Sign in with Firebase Authentication before restoring purchases.',
    );
  });

  test(
    'clears entitlement, verification, restore, and error state on sign-out',
    () async {
      final billing = FakePlayBillingService();
      final backend = FakeSubscriptionBackendDataSource(
        sharedCallLog: billing.callLog,
      );
      final auth = FakeAuthService(
        initialUser: const AuthUser(
          uid: 'uid-test-1',
          email: 'user1@example.com',
        ),
      );
      final container = createTestContainer(
        billing: billing,
        backend: backend,
        authService: auth,
      );
      addTearDown(() {
        container.dispose();
        backend.dispose();
        auth.dispose();
      });

      container.read(subscriptionProvider);

      // Populate entitlement and restore state.
      await container.read(subscriptionProvider.notifier).restorePurchases();
      billing.emitPurchases(<BillingPurchaseUpdate>[
        const BillingPurchaseUpdate(
          purchaseId: 'restore-active-1',
          productId: DemoConfig.monthlyProductId,
          status: BillingPurchaseStatus.restored,
          verificationToken: 'valid_token_for_user1',
          pendingCompletePurchase: false,
        ),
      ]);
      await Future<void>.delayed(const Duration(milliseconds: 10));

      var state = container.read(subscriptionProvider);
      expect(state.tier, SubscriptionTier.pro);
      expect(state.isEntitled, isTrue);
      expect(state.activeProductId, DemoConfig.monthlyProductId);
      expect(state.verificationPhase, VerificationPhase.verifiedEntitled);
      expect(state.restorePhase, RestorePhase.restored);
      expect(state.restoredCount, 1);

      // Sign out and emit null entitlement snapshot.
      await auth.signOut();
      backend.emitEntitlement(null);
      await Future<void>.delayed(const Duration(milliseconds: 10));

      state = container.read(subscriptionProvider);
      expect(state.tier, SubscriptionTier.free);
      expect(state.status, SubscriptionStatus.unverified);
      expect(state.isEntitled, isFalse);
      expect(state.entitlementSource, EntitlementSource.none);
      expect(state.activeProductId, isNull);
      expect(state.basePlanId, isNull);
      expect(state.expiresAt, isNull);
      expect(state.verificationPhase, VerificationPhase.idle);
      expect(state.verificationMessage, isNull);
      expect(state.restorePhase, RestorePhase.idle);
      expect(state.restoreMessage, isNull);
      expect(state.restoredCount, 0);
      expect(state.errorMessage, isNull);
    },
  );

  test(
    'refreshEntitlement preserves existing entitlement on failure, clears error on retry or snapshot, and ignores duplicate requests while loading',
    () async {
      final billing = FakePlayBillingService();
      final backend = FakeSubscriptionBackendDataSource(
        sharedCallLog: billing.callLog,
      );
      final expiry = DateTime.utc(2027, 3, 15).millisecondsSinceEpoch;
      final initialSnapshot = FirestoreEntitlementSnapshot(
        exists: true,
        userId: 'uid-test-1',
        productId: DemoConfig.monthlyProductId,
        basePlanId: 'monthly-base',
        status: SubscriptionStatus.active,
        entitled: true,
        autoRenewing: true,
        expiryTimeMillis: expiry,
      );
      backend.firestoreSnapshot = initialSnapshot;

      final container = createTestContainer(billing: billing, backend: backend);
      addTearDown(() {
        container.dispose();
        backend.dispose();
      });

      final notifier = container.read(subscriptionProvider.notifier);

      // Initial server load succeeds and grants entitlement.
      await notifier.refreshEntitlement();
      var state = container.read(subscriptionProvider);
      expect(state.isEntitled, isTrue);
      expect(state.tier, SubscriptionTier.pro);
      expect(state.status, SubscriptionStatus.active);
      expect(state.activeProductId, DemoConfig.monthlyProductId);
      expect(state.basePlanId, 'monthly-base');
      expect(state.expiresAt?.millisecondsSinceEpoch, expiry);
      expect(state.entitlementSource, EntitlementSource.firestore);
      expect(state.errorMessage, isNull);
      expect(backend.fetchEntitlementCallCount, 1);

      // Subsequent offline failure preserves known entitlement and shows error.
      final refreshCompleter = Completer<FirestoreEntitlementSnapshot?>();
      backend.onFetchEntitlement = () => refreshCompleter.future;

      final firstInFlight = notifier.refreshEntitlement();
      expect(container.read(subscriptionProvider).isLoading, isTrue);
      expect(backend.fetchEntitlementCallCount, 2);

      // Duplicate refresh while loading is ignored.
      final duplicateCall = notifier.refreshEntitlement();
      expect(backend.fetchEntitlementCallCount, 2);

      refreshCompleter.completeError(
        const SubscriptionBackendException(
          code: 'unavailable',
          message:
              'Unable to reach the server. Check your internet connection and tap Refresh Status to retry.',
        ),
      );
      await Future.wait(<Future<void>>[firstInFlight, duplicateCall]);

      state = container.read(subscriptionProvider);
      expect(state.isLoading, isFalse);
      expect(
        state.errorMessage,
        'Unable to reach the server. Check your internet connection and tap Refresh Status to retry.',
      );
      expect(state.isEntitled, isTrue);
      expect(state.tier, SubscriptionTier.pro);
      expect(state.status, SubscriptionStatus.active);
      expect(state.activeProductId, DemoConfig.monthlyProductId);
      expect(state.basePlanId, 'monthly-base');
      expect(state.expiresAt?.millisecondsSinceEpoch, expiry);
      expect(state.entitlementSource, EntitlementSource.firestore);

      // A fresh Firestore snapshot clears the error message automatically.
      backend.emitEntitlement(initialSnapshot);
      await Future<void>.delayed(Duration.zero);
      state = container.read(subscriptionProvider);
      expect(state.errorMessage, isNull);
      expect(state.isEntitled, isTrue);

      // Fail again, then retry after connectivity returns and verify recovery.
      backend.onFetchEntitlement = () async {
        throw const SubscriptionBackendException(
          code: 'deadline-exceeded',
          message:
              'Unable to reach the server. Check your internet connection and tap Refresh Status to retry.',
        );
      };
      await notifier.refreshEntitlement();
      expect(container.read(subscriptionProvider).errorMessage, isNotNull);

      backend.onFetchEntitlement = null;
      backend.firestoreSnapshot = FirestoreEntitlementSnapshot(
        exists: true,
        userId: 'uid-test-1',
        productId: DemoConfig.monthlyProductId,
        basePlanId: 'monthly-base',
        status: SubscriptionStatus.canceled,
        entitled: true,
        autoRenewing: false,
        expiryTimeMillis: expiry,
      );
      await notifier.refreshEntitlement();

      state = container.read(subscriptionProvider);
      expect(state.isLoading, isFalse);
      expect(state.errorMessage, isNull);
      expect(state.status, SubscriptionStatus.canceled);
      expect(state.autoRenewing, isFalse);
      expect(state.isEntitled, isTrue);
    },
  );
}
