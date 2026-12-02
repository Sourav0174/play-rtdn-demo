import '../../../core/config/demo_config.dart';
import '../domain/subscription_verification.dart';
import 'play_billing_service.dart';
import 'subscription_backend_datasource.dart';

/// Coordinates Google Play Billing actions with authoritative server-side
/// verification and Firestore entitlement reads.
class SubscriptionRepository {
  const SubscriptionRepository({
    required this.billingService,
    required this.backend,
  });

  final PlayBillingService billingService;
  final SubscriptionBackendDataSource backend;

  bool get isFirebaseAvailable => backend.isAvailable;

  String? get currentUserId => backend.currentUserId;

  Stream<List<BillingPurchaseUpdate>> get purchaseUpdates =>
      billingService.purchaseUpdates;

  Stream<FirestoreEntitlementSnapshot?> watchEntitlement() =>
      backend.watchEntitlement();

  Future<FirestoreEntitlementSnapshot?> fetchEntitlement() =>
      backend.fetchEntitlement();

  Future<BillingProductLoadResult> loadProducts() {
    return billingService.loadProducts(DemoConfig.subscriptionProductIds);
  }

  Future<bool> startPurchase(String productId) {
    return billingService.purchaseSubscription(productId);
  }

  Future<void> triggerRestore() {
    return billingService.restorePurchases();
  }

  /// Verifies a local purchase on the backend before completing the Play
  /// purchase transaction. Never completes/acknowledges if verification fails.
  Future<ServerVerificationResult> verifyPurchasedItem(
    BillingPurchaseUpdate purchase,
  ) async {
    final token = purchase.verificationToken.trim();
    if (token.isEmpty) {
      throw const SubscriptionBackendException(
        code: 'invalid-argument',
        message: 'Purchase verification token is missing.',
      );
    }

    final result = await backend.verifyPlayPurchase(
      productId: purchase.productId,
      purchaseToken: token,
    );

    await _completeIfPendingAndSafe(purchase, result);
    return result;
  }

  /// Submits a restored purchase token to `restorePlaySubscription`, omitting
  /// `productId` so the server resolves the authoritative SKU from Google Play.
  Future<ServerVerificationResult> restorePurchasedItem(
    BillingPurchaseUpdate purchase,
  ) async {
    final token = purchase.verificationToken.trim();
    if (token.isEmpty) {
      throw const SubscriptionBackendException(
        code: 'invalid-argument',
        message: 'Restored purchase token is missing.',
      );
    }

    final result = await backend.restorePlaySubscription(purchaseToken: token);

    await _completeIfPendingAndSafe(purchase, result);
    return result;
  }

  Future<void> _completeIfPendingAndSafe(
    BillingPurchaseUpdate purchase,
    ServerVerificationResult result,
  ) async {
    if (!purchase.pendingCompletePurchase) {
      return;
    }

    // Only finalize locally after server verification succeeded. Ignore benign
    // platform errors if the backend already acknowledged the purchase on Play.
    try {
      await billingService.completePurchase(purchase);
    } catch (_) {
      if (result.acknowledgementState == 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED') {
        return;
      }
      rethrow;
    }
  }
}
