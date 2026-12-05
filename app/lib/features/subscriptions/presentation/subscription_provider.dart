import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/firebase/firebase_bootstrap.dart';
import '../../auth/data/auth_service.dart';
import '../../auth/presentation/auth_provider.dart';
import '../data/play_billing_service.dart';
import '../data/subscription_backend_datasource.dart';
import '../data/subscription_repository.dart';
import '../domain/subscription_state.dart';
import '../domain/subscription_verification.dart';

/// Holds the startup Firebase initialization outcome.
final firebaseBootstrapProvider = Provider<FirebaseBootstrapState>((ref) {
  return const FirebaseBootstrapState(
    isInitialized: false,
    usingEmulator: false,
    statusMessage: 'Firebase has not been initialized.',
  );
});

/// Injectable Google Play Billing service provider.
final playBillingServiceProvider = Provider<PlayBillingService>((ref) {
  final service = InAppPurchasePlayBillingService();
  ref.onDispose(service.dispose);
  return service;
});

/// Injectable Firebase backend data source provider.
final subscriptionBackendProvider = Provider<SubscriptionBackendDataSource>((
  ref,
) {
  final bootstrap = ref.watch(firebaseBootstrapProvider);
  return FirebaseSubscriptionBackendDataSource(
    firebaseInitialized: bootstrap.isInitialized,
  );
});

final subscriptionRepositoryProvider = Provider<SubscriptionRepository>((ref) {
  final billingService = ref.watch(playBillingServiceProvider);
  final backend = ref.watch(subscriptionBackendProvider);
  return SubscriptionRepository(
    billingService: billingService,
    backend: backend,
  );
});

/// Riverpod notifier managing Google Play products, purchase stream updates,
/// server-side verification, restore, and authoritative entitlement state.
final subscriptionProvider =
    NotifierProvider<SubscriptionNotifier, SubscriptionState>(
      SubscriptionNotifier.new,
    );

class SubscriptionNotifier extends Notifier<SubscriptionState> {
  StreamSubscription<List<BillingPurchaseUpdate>>? _purchaseSub;
  StreamSubscription<FirestoreEntitlementSnapshot?>? _entitlementSub;
  bool _awaitingRestoreBatch = false;

  @override
  SubscriptionState build() {
    final repository = ref.watch(subscriptionRepositoryProvider);

    _purchaseSub?.cancel();
    _purchaseSub = repository.purchaseUpdates.listen(
      _onPurchaseUpdates,
      onError: (Object error) {
        _awaitingRestoreBatch = false;
        state = state.copyWith(
          isLoading: false,
          clearPurchasingProductId: true,
          verificationPhase: VerificationPhase.failed,
          errorMessage: 'Billing stream error: $error',
        );
      },
    );

    _entitlementSub?.cancel();
    _entitlementSub = repository.watchEntitlement().listen(
      _applyFirestoreSnapshot,
      onError: (Object error) {
        state = state.copyWith(
          isLoading: false,
          errorMessage: 'Entitlement stream error: $error',
        );
      },
    );

    ref.listen<AsyncValue<AuthUser?>>(authStateProvider, (previous, next) {
      if (next is! AsyncData<AuthUser?>) {
        return;
      }
      final prevUser = previous is AsyncData<AuthUser?> ? previous.value : null;
      final nextUser = next.value;

      if (nextUser == null) {
        _resetForSignedOut();
      } else if (prevUser != null && prevUser.uid != nextUser.uid) {
        _resetForSignedOut();
        unawaited(refreshEntitlement());
      }
    });

    ref.onDispose(() {
      _purchaseSub?.cancel();
      _entitlementSub?.cancel();
    });

    return SubscriptionState.initialDemo();
  }

  /// Loads Play Store products and fetches the current Firestore entitlement.
  Future<void> initialize() async {
    await Future.wait<void>(<Future<void>>[
      loadProducts(),
      refreshEntitlement(),
    ]);
  }

  Future<void> loadProducts() async {
    state = state.copyWith(isLoadingProducts: true, clearProductsError: true);

    final repository = ref.read(subscriptionRepositoryProvider);
    final result = await repository.loadProducts();

    String? error = result.errorMessage;
    if (error == null && result.isAvailable && result.products.isEmpty) {
      error = result.notFoundIds.isEmpty
          ? 'No subscription products returned by Google Play.'
          : 'Products not found in Play Console: ${result.notFoundIds.join(', ')}';
    }

    state = state.copyWith(
      isBillingAvailable: result.isAvailable,
      isLoadingProducts: false,
      products: result.products,
      productsError: error,
      clearProductsError: error == null,
    );
  }

  Future<void> refreshEntitlement() async {
    if (state.isLoading) {
      return;
    }

    final repository = ref.read(subscriptionRepositoryProvider);
    if (!repository.isFirebaseAvailable) {
      state = state.copyWith(
        isLoading: false,
        tier: SubscriptionTier.free,
        status: SubscriptionStatus.unverified,
        entitled: false,
        entitlementSource: EntitlementSource.none,
        statusMessage:
            'Firebase is not configured. Running in offline demo mode.',
      );
      return;
    }

    if (!_isAuthenticated(repository)) {
      _resetForSignedOut();
      return;
    }

    state = state.copyWith(isLoading: true, clearErrorMessage: true);
    try {
      final snapshot = await repository.fetchEntitlement();
      _applyFirestoreSnapshot(snapshot);
    } on SubscriptionBackendException catch (error) {
      state = state.copyWith(
        isLoading: false,
        errorMessage: error.message,
        statusMessage: 'Failed to load server entitlement (${error.code}).',
      );
    } catch (error) {
      state = state.copyWith(
        isLoading: false,
        errorMessage: 'Failed to load entitlement: $error',
        statusMessage: 'Failed to load server entitlement.',
      );
    }
  }

  Future<void> purchaseProduct(String productId) async {
    final repository = ref.read(subscriptionRepositoryProvider);
    if (!_isAuthenticated(repository)) {
      state = state.copyWith(
        clearPurchasingProductId: true,
        verificationPhase: VerificationPhase.failed,
        errorMessage: 'Sign in with Firebase Authentication before purchasing a subscription.',
      );
      return;
    }

    state = state.copyWith(
      purchasingProductId: productId,
      clearErrorMessage: true,
      verificationPhase: VerificationPhase.idle,
      clearVerificationMessage: true,
    );

    try {
      final launched = await repository.startPurchase(productId);
      if (!launched) {
        state = state.copyWith(
          clearPurchasingProductId: true,
          verificationPhase: VerificationPhase.failed,
          errorMessage: 'Google Play Billing declined to start the purchase.',
        );
      }
    } catch (error) {
      state = state.copyWith(
        clearPurchasingProductId: true,
        verificationPhase: VerificationPhase.failed,
        errorMessage: 'Unable to start purchase: $error',
      );
    }
  }

  Future<void> restorePurchases() async {
    final repository = ref.read(subscriptionRepositoryProvider);
    if (!_isAuthenticated(repository)) {
      state = state.copyWith(
        isLoading: false,
        restorePhase: RestorePhase.failed,
        restoreMessage: 'Authentication required to restore purchases.',
        errorMessage:
            'Sign in with Firebase Authentication before restoring purchases.',
      );
      return;
    }

    _awaitingRestoreBatch = true;
    state = state.copyWith(
      isLoading: true,
      restorePhase: RestorePhase.restoring,
      restoreMessage: 'Querying Google Play for existing purchases...',
      clearErrorMessage: true,
      restoredCount: 0,
    );

    try {
      await repository.triggerRestore();
    } catch (error) {
      _awaitingRestoreBatch = false;
      state = state.copyWith(
        isLoading: false,
        restorePhase: RestorePhase.failed,
        restoreMessage: 'Failed to query Play Store purchases.',
        errorMessage: 'Restore failed: $error',
      );
    }
  }

  bool _isAuthenticated(SubscriptionRepository repository) {
    final authUser = ref.read(authServiceProvider).currentUser;
    return repository.isFirebaseAvailable &&
        authUser != null &&
        repository.currentUserId != null;
  }

  void _resetForSignedOut() {
    _awaitingRestoreBatch = false;
    state = state.copyWith(
      isLoading: false,
      tier: SubscriptionTier.free,
      status: SubscriptionStatus.unverified,
      entitled: false,
      entitlementSource: EntitlementSource.none,
      clearActiveProductId: true,
      clearBasePlanId: true,
      autoRenewing: false,
      clearExpiresAt: true,
      clearPurchasingProductId: true,
      verificationPhase: VerificationPhase.idle,
      clearVerificationMessage: true,
      restorePhase: RestorePhase.idle,
      clearRestoreMessage: true,
      restoredCount: 0,
      clearErrorMessage: true,
      statusMessage: 'Signed out. Sign in with Firebase Authentication to verify subscriptions.',
    );
  }

  Future<void> _onPurchaseUpdates(List<BillingPurchaseUpdate> updates) async {
    final restoredItems = updates
        .where((item) => item.status == BillingPurchaseStatus.restored)
        .toList(growable: false);

    if (_awaitingRestoreBatch &&
        (updates.isEmpty ||
            (restoredItems.isEmpty &&
                updates.every(
                  (item) => item.status != BillingPurchaseStatus.purchased,
                )))) {
      _awaitingRestoreBatch = false;
      state = state.copyWith(
        isLoading: false,
        restorePhase: RestorePhase.empty,
        restoreMessage: 'No existing Play Store purchases found to restore.',
        restoredCount: 0,
      );
    }

    if (restoredItems.isNotEmpty) {
      _awaitingRestoreBatch = false;
      await _handleRestoredBatch(restoredItems);
    }

    for (final update in updates) {
      if (update.status != BillingPurchaseStatus.restored) {
        await _handleSinglePurchaseUpdate(update);
      }
    }
  }

  Future<void> _handleSinglePurchaseUpdate(BillingPurchaseUpdate update) async {
    switch (update.status) {
      case BillingPurchaseStatus.pending:
        state = state.copyWith(
          isLoading: true,
          purchasingProductId: update.productId,
          verificationPhase: VerificationPhase.verifying,
          verificationMessage:
              'Purchase is pending payment settlement on Google Play.',
        );
        return;

      case BillingPurchaseStatus.canceled:
        state = state.copyWith(
          isLoading: false,
          clearPurchasingProductId: true,
          verificationPhase: VerificationPhase.idle,
          verificationMessage: 'Purchase canceled.',
          clearErrorMessage: true,
        );
        return;

      case BillingPurchaseStatus.error:
        state = state.copyWith(
          isLoading: false,
          clearPurchasingProductId: true,
          verificationPhase: VerificationPhase.failed,
          verificationMessage: 'Google Play purchase failed.',
          errorMessage:
              update.errorMessage ?? 'Purchase failed on Google Play.',
        );
        return;

      case BillingPurchaseStatus.purchased:
        await _verifyPurchasedItem(update);
        return;

      case BillingPurchaseStatus.restored:
        return;
    }
  }

  Future<void> _verifyPurchasedItem(BillingPurchaseUpdate update) async {
    // Show local completion distinctly without granting entitlement until
    // verifyPlayPurchase returns an authoritative server decision.
    state = state.copyWith(
      isLoading: true,
      purchasingProductId: update.productId,
      verificationPhase: VerificationPhase.purchasedLocally,
      verificationMessage:
          'Purchase completed locally. Preparing server verification...',
      clearErrorMessage: true,
    );

    state = state.copyWith(
      verificationPhase: VerificationPhase.verifying,
      verificationMessage: 'Server verification pending...',
    );

    final repository = ref.read(subscriptionRepositoryProvider);
    try {
      final result = await repository.verifyPurchasedItem(update);
      _applyServerVerificationResult(result);
      await _preferFirestoreAfterVerification(repository);
    } on SubscriptionBackendException catch (error) {
      state = state.copyWith(
        isLoading: false,
        clearPurchasingProductId: true,
        verificationPhase: VerificationPhase.failed,
        verificationMessage: 'Server verification failed.',
        errorMessage: error.message,
      );
    } catch (error) {
      state = state.copyWith(
        isLoading: false,
        clearPurchasingProductId: true,
        verificationPhase: VerificationPhase.failed,
        verificationMessage: 'Server verification failed.',
        errorMessage: 'Unexpected verification error: $error',
      );
    }
  }

  Future<void> _handleRestoredBatch(
    List<BillingPurchaseUpdate> restoredItems,
  ) async {
    final seenTokens = <String>{};
    final uniqueItems = <BillingPurchaseUpdate>[];
    for (final item in restoredItems) {
      final token = item.verificationToken.trim();
      if (token.isNotEmpty && seenTokens.add(token)) {
        uniqueItems.add(item);
      }
    }

    if (uniqueItems.isEmpty) {
      state = state.copyWith(
        isLoading: false,
        restorePhase: RestorePhase.empty,
        restoreMessage: 'No valid purchase tokens found to restore.',
        restoredCount: 0,
      );
      return;
    }

    state = state.copyWith(
      isLoading: true,
      restorePhase: RestorePhase.restoring,
      restoreMessage:
          'Verifying ${uniqueItems.length} restored purchase record(s) with server...',
      verificationPhase: VerificationPhase.verifying,
      verificationMessage: 'Server verification pending...',
      clearErrorMessage: true,
    );

    final repository = ref.read(subscriptionRepositoryProvider);
    final results = <ServerVerificationResult>[];
    final errors = <String>[];

    for (final item in uniqueItems) {
      try {
        final result = await repository.restorePurchasedItem(item);
        results.add(result);
      } on SubscriptionBackendException catch (error) {
        errors.add(error.message);
      } catch (error) {
        errors.add(error.toString());
      }
    }

    if (results.isEmpty) {
      state = state.copyWith(
        isLoading: false,
        restorePhase: RestorePhase.failed,
        restoreMessage: 'No restored purchases passed server verification.',
        verificationPhase: VerificationPhase.failed,
        verificationMessage: 'Verification failed during restore.',
        errorMessage: errors.isNotEmpty ? errors.first : 'Restore failed.',
        restoredCount: 0,
      );
      return;
    }

    final preferredResult = results.firstWhere(
      (res) => res.entitled,
      orElse: () => results.last,
    );
    _applyServerVerificationResult(preferredResult);
    await _preferFirestoreAfterVerification(repository);

    final partialErrorNote = errors.isEmpty
        ? ''
        : ' (${errors.length} record(s) failed verification)';
    state = state.copyWith(
      isLoading: false,
      restorePhase: RestorePhase.restored,
      restoredCount: results.length,
      restoreMessage:
          'Verified ${results.length} restored purchase(s)$partialErrorNote.',
      errorMessage: errors.isEmpty ? null : errors.first,
      clearErrorMessage: errors.isEmpty,
    );
  }

  void _applyServerVerificationResult(ServerVerificationResult result) {
    final phase = result.entitled
        ? VerificationPhase.verifiedEntitled
        : VerificationPhase.verifiedNotEntitled;
    final ackSuffix = result.acknowledgementState == 'ACKNOWLEDGEMENT_FAILED'
        ? ' (Play acknowledgement pending retry)'
        : '';

    state = state.copyWith(
      isLoading: false,
      clearPurchasingProductId: true,
      tier: result.entitled ? SubscriptionTier.pro : SubscriptionTier.free,
      status: result.status,
      entitled: result.entitled,
      activeProductId: result.productId.isEmpty ? null : result.productId,
      autoRenewing: result.autoRenewing,
      expiresAt: result.expiresAt,
      clearExpiresAt: result.expiresAt == null,
      entitlementSource: EntitlementSource.backendCallable,
      lastSyncedAt: DateTime.now(),
      verificationPhase: phase,
      verificationMessage: '${phase.label}$ackSuffix.',
      statusMessage: result.entitled
          ? 'Server verified active entitlement for ${result.productId}.'
          : 'Server verified status ${result.status.label}; not entitled.',
      clearErrorMessage: true,
    );
  }

  Future<void> _preferFirestoreAfterVerification(
    SubscriptionRepository repository,
  ) async {
    try {
      final firestoreSnap = await repository.fetchEntitlement();
      if (firestoreSnap != null && firestoreSnap.exists) {
        _applyFirestoreSnapshot(firestoreSnap, preserveVerificationPhase: true);
      }
    } catch (_) {
      // Retain backend callable result if Firestore read fails transiently.
    }
  }

  void _applyFirestoreSnapshot(
    FirestoreEntitlementSnapshot? snapshot, {
    bool preserveVerificationPhase = false,
  }) {
    if (snapshot == null) {
      _resetForSignedOut();
      return;
    }

    if (!snapshot.exists) {
      state = state.copyWith(
        isLoading: false,
        tier: SubscriptionTier.free,
        status: SubscriptionStatus.unverified,
        entitled: false,
        entitlementSource: EntitlementSource.firestore,
        clearActiveProductId: true,
        clearBasePlanId: true,
        autoRenewing: false,
        clearExpiresAt: true,
        lastSyncedAt: DateTime.now(),
        clearErrorMessage: true,
        statusMessage: 'No entitlement document found in Firestore yet.',
      );
      return;
    }

    final nextPhase = preserveVerificationPhase
        ? state.verificationPhase
        : (snapshot.entitled
              ? VerificationPhase.verifiedEntitled
              : VerificationPhase.verifiedNotEntitled);

    state = state.copyWith(
      isLoading: false,
      tier: snapshot.entitled ? SubscriptionTier.pro : SubscriptionTier.free,
      status: snapshot.status,
      entitled: snapshot.entitled,
      activeProductId: snapshot.productId,
      basePlanId: snapshot.basePlanId,
      clearBasePlanId: snapshot.basePlanId == null,
      autoRenewing: snapshot.autoRenewing,
      expiresAt: snapshot.expiresAt,
      clearExpiresAt: snapshot.expiresAt == null,
      entitlementSource: EntitlementSource.firestore,
      lastSyncedAt: DateTime.now(),
      verificationPhase: nextPhase,
      clearErrorMessage: true,
      statusMessage: 'Loaded server-managed entitlement from Firestore.',
    );
  }
}
