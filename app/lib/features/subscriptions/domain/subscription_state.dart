import 'package:flutter/foundation.dart';

import 'subscription_product.dart';
import 'subscription_verification.dart';

/// Entitlement tier derived from server-verified subscription state.
enum SubscriptionTier {
  free('Free'),
  pro('Pro');

  const SubscriptionTier(this.label);
  final String label;
}

/// High-level lifecycle status mirroring Google Play subscription states.
enum SubscriptionStatus {
  unverified('Unverified'),
  active('Active'),
  inGracePeriod('Grace Period'),
  onHold('Account Hold'),
  paused('Paused'),
  canceled('Canceled'),
  expired('Expired'),
  pending('Pending'),
  pendingPurchaseCanceled('Pending Canceled');

  const SubscriptionStatus(this.label);
  final String label;
}

/// Identifies where the currently displayed entitlement originated.
enum EntitlementSource {
  none('None'),
  firestore('Firestore (server-managed)'),
  backendCallable('Cloud Function response');

  const EntitlementSource(this.label);
  final String label;
}

SubscriptionStatus parseSubscriptionStatus(String raw) {
  switch (raw.toUpperCase()) {
    case 'ACTIVE':
      return SubscriptionStatus.active;
    case 'IN_GRACE_PERIOD':
      return SubscriptionStatus.inGracePeriod;
    case 'ON_HOLD':
      return SubscriptionStatus.onHold;
    case 'PAUSED':
      return SubscriptionStatus.paused;
    case 'CANCELED':
      return SubscriptionStatus.canceled;
    case 'EXPIRED':
      return SubscriptionStatus.expired;
    case 'PENDING':
      return SubscriptionStatus.pending;
    case 'PENDING_PURCHASE_CANCELED':
      return SubscriptionStatus.pendingPurchaseCanceled;
    default:
      return SubscriptionStatus.unverified;
  }
}

/// Immutable state representing the subscription demo, products, verification,
/// and restore status.
@immutable
class SubscriptionState {
  const SubscriptionState({
    required this.tier,
    required this.status,
    required this.entitled,
    required this.statusMessage,
    required this.isLoading,
    this.entitlementSource = EntitlementSource.none,
    this.activeProductId,
    this.basePlanId,
    this.autoRenewing = false,
    this.expiresAt,
    this.lastSyncedAt,
    this.isBillingAvailable = false,
    this.isLoadingProducts = false,
    this.products = const <SubscriptionProduct>[],
    this.productsError,
    this.purchasingProductId,
    this.verificationPhase = VerificationPhase.idle,
    this.verificationMessage,
    this.errorMessage,
    this.restorePhase = RestorePhase.idle,
    this.restoreMessage,
    this.restoredCount = 0,
  });

  factory SubscriptionState.initialDemo() {
    return const SubscriptionState(
      tier: SubscriptionTier.free,
      status: SubscriptionStatus.unverified,
      entitled: false,
      statusMessage:
          'Ready. Entitlement is granted only after server verification.',
      isLoading: false,
    );
  }

  final SubscriptionTier tier;
  final SubscriptionStatus status;
  final bool entitled;
  final String statusMessage;
  final bool isLoading;
  final EntitlementSource entitlementSource;
  final String? activeProductId;
  final String? basePlanId;
  final bool autoRenewing;
  final DateTime? expiresAt;
  final DateTime? lastSyncedAt;

  final bool isBillingAvailable;
  final bool isLoadingProducts;
  final List<SubscriptionProduct> products;
  final String? productsError;

  final String? purchasingProductId;
  final VerificationPhase verificationPhase;
  final String? verificationMessage;
  final String? errorMessage;

  final RestorePhase restorePhase;
  final String? restoreMessage;
  final int restoredCount;

  bool get isEntitled => entitled;

  SubscriptionState copyWith({
    SubscriptionTier? tier,
    SubscriptionStatus? status,
    bool? entitled,
    String? statusMessage,
    bool? isLoading,
    EntitlementSource? entitlementSource,
    String? activeProductId,
    bool clearActiveProductId = false,
    String? basePlanId,
    bool clearBasePlanId = false,
    bool? autoRenewing,
    DateTime? expiresAt,
    bool clearExpiresAt = false,
    DateTime? lastSyncedAt,
    bool? isBillingAvailable,
    bool? isLoadingProducts,
    List<SubscriptionProduct>? products,
    String? productsError,
    bool clearProductsError = false,
    String? purchasingProductId,
    bool clearPurchasingProductId = false,
    VerificationPhase? verificationPhase,
    String? verificationMessage,
    bool clearVerificationMessage = false,
    String? errorMessage,
    bool clearErrorMessage = false,
    RestorePhase? restorePhase,
    String? restoreMessage,
    bool clearRestoreMessage = false,
    int? restoredCount,
  }) {
    return SubscriptionState(
      tier: tier ?? this.tier,
      status: status ?? this.status,
      entitled: entitled ?? this.entitled,
      statusMessage: statusMessage ?? this.statusMessage,
      isLoading: isLoading ?? this.isLoading,
      entitlementSource: entitlementSource ?? this.entitlementSource,
      activeProductId: clearActiveProductId
          ? null
          : (activeProductId ?? this.activeProductId),
      basePlanId: clearBasePlanId ? null : (basePlanId ?? this.basePlanId),
      autoRenewing: autoRenewing ?? this.autoRenewing,
      expiresAt: clearExpiresAt ? null : (expiresAt ?? this.expiresAt),
      lastSyncedAt: lastSyncedAt ?? this.lastSyncedAt,
      isBillingAvailable: isBillingAvailable ?? this.isBillingAvailable,
      isLoadingProducts: isLoadingProducts ?? this.isLoadingProducts,
      products: products ?? this.products,
      productsError: clearProductsError
          ? null
          : (productsError ?? this.productsError),
      purchasingProductId: clearPurchasingProductId
          ? null
          : (purchasingProductId ?? this.purchasingProductId),
      verificationPhase: verificationPhase ?? this.verificationPhase,
      verificationMessage: clearVerificationMessage
          ? null
          : (verificationMessage ?? this.verificationMessage),
      errorMessage: clearErrorMessage
          ? null
          : (errorMessage ?? this.errorMessage),
      restorePhase: restorePhase ?? this.restorePhase,
      restoreMessage: clearRestoreMessage
          ? null
          : (restoreMessage ?? this.restoreMessage),
      restoredCount: restoredCount ?? this.restoredCount,
    );
  }
}
