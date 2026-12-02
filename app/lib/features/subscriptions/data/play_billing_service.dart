import 'dart:async';
import 'dart:developer' as developer;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_android/billing_client_wrappers.dart';
import 'package:in_app_purchase_android/in_app_purchase_android.dart';

import '../../../core/config/demo_config.dart';
import '../domain/subscription_product.dart';

/// Normalized billing update status decoupled from plugin internals.
enum BillingPurchaseStatus { pending, purchased, restored, canceled, error }

/// Normalized purchase event emitted by [PlayBillingService.purchaseUpdates].
@immutable
class BillingPurchaseUpdate {
  const BillingPurchaseUpdate({
    required this.purchaseId,
    required this.productId,
    required this.status,
    required this.verificationToken,
    required this.pendingCompletePurchase,
    this.errorMessage,
    this.rawDetails,
  });

  final String purchaseId;
  final String productId;
  final BillingPurchaseStatus status;
  final String verificationToken;
  final bool pendingCompletePurchase;
  final String? errorMessage;
  final PurchaseDetails? rawDetails;
}

/// Result of querying subscription SKUs from the store.
@immutable
class BillingProductLoadResult {
  const BillingProductLoadResult({
    required this.isAvailable,
    required this.products,
    this.notFoundIds = const <String>[],
    this.errorMessage,
  });

  final bool isAvailable;
  final List<SubscriptionProduct> products;
  final List<String> notFoundIds;
  final String? errorMessage;
}

/// Abstraction over platform in-app billing for testability.
abstract class PlayBillingService {
  Stream<List<BillingPurchaseUpdate>> get purchaseUpdates;

  Future<BillingProductLoadResult> loadProducts(Set<String> productIds);

  Future<bool> purchaseSubscription(String productId);

  Future<void> restorePurchases();

  Future<void> completePurchase(BillingPurchaseUpdate purchase);

  void dispose();
}

/// Lightweight billing error metadata without sensitive purchase tokens.
@immutable
class BillingErrorInfo {
  const BillingErrorInfo({
    required this.code,
    required this.message,
    this.details,
  });

  final String code;
  final String message;
  final Object? details;

  String toDiagnosticString() {
    final parts = <String>[
      if (code.trim().isNotEmpty) 'code=${code.trim()}',
      if (message.trim().isNotEmpty) 'message=${message.trim()}',
      if (details != null && details.toString().trim().isNotEmpty)
        'details=$details',
    ];
    return parts.join(', ');
  }
}

/// Android-specific billing lifecycle and diagnostic bridge.
abstract class AndroidBillingBridge {
  Future<void> reconnectBillingClient();

  Future<bool> isSubscriptionsSupported();

  Future<BillingErrorInfo?> probeBillingError();
}

class _DefaultAndroidBillingBridge implements AndroidBillingBridge {
  _DefaultAndroidBillingBridge(this._client);

  final InAppPurchase _client;

  InAppPurchaseAndroidPlatformAddition? get _addition =>
      _client.getPlatformAddition<InAppPurchaseAndroidPlatformAddition?>();

  @override
  Future<void> reconnectBillingClient() async {
    final addition = _addition;
    if (addition == null) {
      return;
    }
    await addition.setBillingChoice(BillingChoiceMode.playBillingOnly);
  }

  @override
  Future<bool> isSubscriptionsSupported() async {
    final addition = _addition;
    if (addition == null) {
      return true;
    }
    return addition.isFeatureSupported(BillingClientFeature.subscriptions);
  }

  @override
  Future<BillingErrorInfo?> probeBillingError() async {
    final addition = _addition;
    if (addition == null) {
      return null;
    }
    // Only inspect QueryPurchaseDetailsResponse.error; never read or log
    // pastPurchases tokens during diagnostics.
    final response = await addition.queryPastPurchases();
    final error = response.error;
    if (error == null) {
      return null;
    }
    return BillingErrorInfo(
      code: error.code,
      message: error.message,
      details: error.details,
    );
  }
}

/// Google Play Billing implementation backed by `package:in_app_purchase`.
class InAppPurchasePlayBillingService implements PlayBillingService {
  InAppPurchasePlayBillingService({
    InAppPurchase? inAppPurchase,
    AndroidBillingBridge? androidBridge,
    void Function(String message)? logger,
  }) : _inAppPurchaseOverride = inAppPurchase,
       _androidBridgeOverride = androidBridge,
       _logger = logger ?? _defaultLogger;

  final InAppPurchase? _inAppPurchaseOverride;
  final AndroidBillingBridge? _androidBridgeOverride;
  final void Function(String message) _logger;
  final Map<String, ProductDetails> _productCache = <String, ProductDetails>{};

  static const Map<String, String>
  _billingResponseDescriptions = <String, String>{
    'billingUnavailable': 'Google Play Billing is unavailable on this device/account (BILLING_UNAVAILABLE). Verify Play Store is signed in, updated, and supported.',
    'serviceUnavailable': 'Google Play Billing service is temporarily unavailable (SERVICE_UNAVAILABLE). Check connectivity and Play Store status.',
    'serviceDisconnected': 'Google Play Billing service disconnected (SERVICE_DISCONNECTED). Retry loading subscription products.',
    'serviceTimeout': 'Google Play Billing connection timed out (SERVICE_TIMEOUT). Retry loading subscription products.',
    'featureNotSupported': 'Google Play subscriptions are not supported by this Play Store client (FEATURE_NOT_SUPPORTED). Update the Google Play Store app.',
    'developerError': 'Google Play Billing configuration error (DEVELOPER_ERROR). Verify package ID, signing certificate, and Play Console product configuration.',
    'networkError':
        'Google Play Billing failed due to a network error (NETWORK_ERROR).',
    'itemUnavailable': 'Requested subscription product is unavailable in Google Play (ITEM_UNAVAILABLE).',
    'error': 'Google Play Billing returned an internal error (ERROR).',
  };

  static const Set<String> _unavailableResponseTokens = <String>{
    'billingUnavailable',
    'serviceUnavailable',
    'serviceDisconnected',
    'serviceTimeout',
    'featureNotSupported',
  };

  InAppPurchase get _client => _inAppPurchaseOverride ?? InAppPurchase.instance;

  AndroidBillingBridge? get _androidBridge {
    if (_androidBridgeOverride != null) {
      return _androidBridgeOverride;
    }
    if (_inAppPurchaseOverride == null &&
        defaultTargetPlatform == TargetPlatform.android) {
      return _DefaultAndroidBillingBridge(_client);
    }
    return null;
  }

  static void _defaultLogger(String message) {
    developer.log(message, name: 'PlayBillingService');
    if (kDebugMode) {
      debugPrint('[PlayBillingService] $message');
    }
  }

  void _log(String message) => _logger(message);

  @override
  Stream<List<BillingPurchaseUpdate>> get purchaseUpdates =>
      _client.purchaseStream.map(
        (purchases) =>
            purchases.map(_mapPurchaseDetails).toList(growable: false),
      );

  @override
  Future<BillingProductLoadResult> loadProducts(Set<String> productIds) async {
    try {
      final availability = await _ensureBillingAvailable();
      if (!availability.isAvailable) {
        return BillingProductLoadResult(
          isAvailable: false,
          products: const <SubscriptionProduct>[],
          errorMessage: availability.errorMessage,
        );
      }

      final subscriptionsSupported = await _checkSubscriptionsSupported();
      if (subscriptionsSupported == false) {
        const message =
            'Google Play Billing connected, but subscriptions are not supported by this Play Store client (FEATURE_NOT_SUPPORTED).';
        _log(message);
        return const BillingProductLoadResult(
          isAvailable: false,
          products: <SubscriptionProduct>[],
          errorMessage: message,
        );
      }

      _log('Querying Play product details for SKUs: ${productIds.toList()}');
      final response = await _client.queryProductDetails(productIds);
      _productCache.clear();
      for (final details in response.productDetails) {
        _productCache[details.id] = details;
      }

      final products =
          response.productDetails
              .map(
                (details) => SubscriptionProduct(
                  id: details.id,
                  title: details.title,
                  description: details.description,
                  price: details.price,
                  rawPrice: details.rawPrice,
                  currencyCode: details.currencyCode,
                ),
              )
              .toList()
            ..sort((a, b) {
              final orderComparison = _sortOrder(a.id)
                  .compareTo(_sortOrder(b.id));
              return orderComparison != 0
                  ? orderComparison
                  : a.id.compareTo(b.id);
            });

      final loadedIds = products.map((p) => p.id).toList(growable: false);
      _log(
        'queryProductDetails completed: loaded=$loadedIds, '
        'notFound=${response.notFoundIDs}, '
        'error=${response.error == null ? 'none' : _errorInfoFromIapError(response.error!).toDiagnosticString()}',
      );

      BillingErrorInfo? effectiveError = response.error == null
          ? null
          : _errorInfoFromIapError(response.error!);
      if (effectiveError == null && products.isEmpty) {
        // in_app_purchase_android drops ProductDetailsResponseWrapper.billingResult,
        // so probe queryPurchases only for its BillingResponse error metadata.
        effectiveError = await _safeProbeBillingError();
        if (effectiveError != null) {
          _log(
            'Empty product response diagnosed via BillingClient probe: '
            '${effectiveError.toDiagnosticString()}',
          );
        }
      }

      final diagnosticMessage = effectiveError == null
          ? null
          : _formatBillingError(effectiveError);
      final stillAvailable =
          effectiveError == null ||
          !_containsAnyToken(
            effectiveError.toDiagnosticString(),
            _unavailableResponseTokens,
          );

      return BillingProductLoadResult(
        isAvailable: stillAvailable,
        products: List<SubscriptionProduct>.unmodifiable(products),
        notFoundIds: List<String>.unmodifiable(response.notFoundIDs),
        errorMessage: diagnosticMessage,
      );
    } on PlatformException catch (error) {
      final info = _errorInfoFromPlatformException(error);
      _log('loadProducts PlatformException: ${info.toDiagnosticString()}');
      return BillingProductLoadResult(
        isAvailable: false,
        products: const <SubscriptionProduct>[],
        errorMessage: _formatBillingError(info),
      );
    } catch (error) {
      _log('loadProducts unexpected error: $error');
      return BillingProductLoadResult(
        isAvailable: false,
        products: const <SubscriptionProduct>[],
        errorMessage: 'Failed to load store products: $error',
      );
    }
  }

  Future<({bool isAvailable, String? errorMessage})>
  _ensureBillingAvailable() async {
    final initial = await _readIsAvailable();
    if (initial.isAvailable) {
      _log('BillingClient isAvailable=true on initial check.');
      return (isAvailable: true, errorMessage: null);
    }

    _log(
      'BillingClient unavailable on initial check '
      '(error=${initial.error?.toDiagnosticString() ?? 'isReady=false'}). '
      'Attempting reconnection...',
    );

    final reconnectError = await _tryReconnectBillingClient();
    if (reconnectError != null) {
      _log(
        'BillingClient reconnect attempt failed: '
        '${reconnectError.toDiagnosticString()}',
      );
    }

    final retry = await _readIsAvailable();
    if (retry.isAvailable) {
      _log('BillingClient became available after reconnection.');
      return (isAvailable: true, errorMessage: null);
    }

    final probedError = await _safeProbeBillingError();
    final bestError =
        probedError ?? retry.error ?? reconnectError ?? initial.error;
    final diagnostic = bestError == null
        ? 'Google Play Billing is unavailable on this device after reconnection attempt (BillingClient not ready).'
        : _formatBillingError(bestError);

    _log(
      'BillingClient still unavailable after reconnection: '
      '${bestError?.toDiagnosticString() ?? 'isReady=false'}',
    );
    return (isAvailable: false, errorMessage: diagnostic);
  }

  Future<({bool isAvailable, BillingErrorInfo? error})>
  _readIsAvailable() async {
    try {
      final available = await _client.isAvailable();
      return (isAvailable: available, error: null);
    } on PlatformException catch (error) {
      return (
        isAvailable: false,
        error: _errorInfoFromPlatformException(error),
      );
    }
  }

  Future<BillingErrorInfo?> _tryReconnectBillingClient() async {
    final bridge = _androidBridge;
    if (bridge == null) {
      return null;
    }
    try {
      await bridge.reconnectBillingClient();
      return null;
    } on PlatformException catch (error) {
      return _errorInfoFromPlatformException(error);
    } catch (error) {
      return BillingErrorInfo(
        code: 'reconnect_failed',
        message: error.toString(),
      );
    }
  }

  Future<bool?> _checkSubscriptionsSupported() async {
    final bridge = _androidBridge;
    if (bridge == null) {
      return null;
    }
    try {
      final supported = await bridge.isSubscriptionsSupported();
      _log('BillingClientFeature.subscriptions supported=$supported');
      return supported;
    } on PlatformException catch (error) {
      _log(
        'isFeatureSupported(subscriptions) failed: '
        '${_errorInfoFromPlatformException(error).toDiagnosticString()}',
      );
      return null;
    } catch (error) {
      _log('isFeatureSupported(subscriptions) failed: $error');
      return null;
    }
  }

  Future<BillingErrorInfo?> _safeProbeBillingError() async {
    final bridge = _androidBridge;
    if (bridge == null) {
      return null;
    }
    try {
      return await bridge.probeBillingError();
    } on PlatformException catch (error) {
      return _errorInfoFromPlatformException(error);
    } catch (error) {
      return BillingErrorInfo(code: 'probe_failed', message: error.toString());
    }
  }

  static BillingErrorInfo _errorInfoFromPlatformException(
    PlatformException error,
  ) {
    return BillingErrorInfo(
      code: error.code,
      message: error.message ?? '',
      details: error.details,
    );
  }

  static BillingErrorInfo _errorInfoFromIapError(IAPError error) {
    return BillingErrorInfo(
      code: error.code,
      message: error.message,
      details: error.details,
    );
  }

  static String _formatBillingError(BillingErrorInfo info) {
    final combined = info.toDiagnosticString();
    for (final entry in _billingResponseDescriptions.entries) {
      if (combined.contains(entry.key)) {
        final rawDetails = combined.trim();
        return rawDetails.isEmpty
            ? entry.value
            : '${entry.value} [$rawDetails]';
      }
    }

    if (info.code == 'UNAVAILABLE' &&
        info.message.toLowerCase().contains('billingclient is unset')) {
      return 'Google Play Billing client is disconnected ($combined). Retry loading subscription products.';
    }

    return combined.isEmpty
        ? 'Google Play Billing is unavailable on this device.'
        : 'Google Play Billing unavailable: $combined';
  }

  static bool _containsAnyToken(String haystack, Set<String> tokens) {
    for (final token in tokens) {
      if (haystack.contains(token)) {
        return true;
      }
    }
    return false;
  }

  @override
  Future<bool> purchaseSubscription(String productId) async {
    final details = _productCache[productId];
    if (details == null) {
      throw StateError(
        'Product $productId is not loaded. Refresh store products first.',
      );
    }

    _log('Starting subscription purchase flow for productId=$productId');
    try {
      // Subscriptions use buyNonConsumable; never auto-consume subscription purchases.
      final launched = await _client.buyNonConsumable(
        purchaseParam: PurchaseParam(productDetails: details),
      );
      _log('buyNonConsumable(productId=$productId) launched=$launched');
      return launched;
    } on PlatformException catch (error) {
      final info = _errorInfoFromPlatformException(error);
      _log(
        'purchaseSubscription(productId=$productId) PlatformException: '
        '${info.toDiagnosticString()}',
      );
      rethrow;
    }
  }

  @override
  Future<void> restorePurchases() async {
    _log('Starting Google Play restorePurchases');
    try {
      await _client.restorePurchases();
      _log('restorePurchases call completed.');
    } on PlatformException catch (error) {
      final info = _errorInfoFromPlatformException(error);
      _log('restorePurchases PlatformException: ${info.toDiagnosticString()}');
      rethrow;
    }
  }

  @override
  Future<void> completePurchase(BillingPurchaseUpdate purchase) async {
    final raw = purchase.rawDetails;
    if (raw == null || !purchase.pendingCompletePurchase) {
      return;
    }
    _log('Completing pending purchase for productId=${purchase.productId}');
    await _client.completePurchase(raw);
  }

  @override
  void dispose() {
    _productCache.clear();
  }

  static int _sortOrder(String productId) {
    final configuredIndex = DemoConfig.referenceProductIds.indexOf(productId);
    return configuredIndex >= 0
        ? configuredIndex
        : DemoConfig.referenceProductIds.length;
  }

  BillingPurchaseUpdate _mapPurchaseDetails(PurchaseDetails details) {
    final status = switch (details.status) {
      PurchaseStatus.pending => BillingPurchaseStatus.pending,
      PurchaseStatus.purchased => BillingPurchaseStatus.purchased,
      PurchaseStatus.restored => BillingPurchaseStatus.restored,
      PurchaseStatus.canceled => BillingPurchaseStatus.canceled,
      PurchaseStatus.error => BillingPurchaseStatus.error,
    };

    final errorInfo = details.error == null
        ? 'none'
        : _errorInfoFromIapError(details.error!).toDiagnosticString();
    _log(
      'Purchase stream update: productId=${details.productID}, '
      'status=${details.status.name}, '
      'pendingComplete=${details.pendingCompletePurchase}, '
      'error=$errorInfo',
    );

    return BillingPurchaseUpdate(
      purchaseId: details.purchaseID ?? '',
      productId: details.productID,
      status: status,
      verificationToken: details.verificationData.serverVerificationData,
      pendingCompletePurchase: details.pendingCompletePurchase,
      errorMessage: details.error?.message,
      rawDetails: details,
    );
  }
}
