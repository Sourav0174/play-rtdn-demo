import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_platform_interface/in_app_purchase_platform_interface.dart';
import 'package:play_rtdn_demo/core/config/demo_config.dart';
import 'package:play_rtdn_demo/features/subscriptions/data/play_billing_service.dart';

class FakeInAppPurchase implements InAppPurchase {
  final StreamController<List<PurchaseDetails>> _purchaseController =
      StreamController<List<PurchaseDetails>>.broadcast();

  final List<Object> availabilityResponses = <Object>[];
  int isAvailableCallCount = 0;
  final List<Set<String>> queriedProductIdSets = <Set<String>>[];

  ProductDetailsResponse queryResponse = ProductDetailsResponse(
    productDetails: <ProductDetails>[],
    notFoundIDs: <String>[],
  );

  @override
  Stream<List<PurchaseDetails>> get purchaseStream =>
      _purchaseController.stream;

  void emitPurchaseDetails(List<PurchaseDetails> updates) {
    _purchaseController.add(updates);
  }

  @override
  Future<bool> isAvailable() async {
    final index = isAvailableCallCount++;
    if (index >= availabilityResponses.length) {
      return availabilityResponses.isEmpty
          ? true
          : availabilityResponses.last as bool;
    }
    final next = availabilityResponses[index];
    if (next is Exception) {
      throw next;
    }
    return next as bool;
  }

  @override
  Future<ProductDetailsResponse> queryProductDetails(
    Set<String> identifiers,
  ) async {
    queriedProductIdSets.add(Set<String>.unmodifiable(identifiers));
    return queryResponse;
  }

  @override
  Future<bool> buyNonConsumable({required PurchaseParam purchaseParam}) async =>
      true;

  @override
  Future<bool> buyConsumable({
    required PurchaseParam purchaseParam,
    bool autoConsume = true,
  }) async => false;

  @override
  Future<void> completePurchase(PurchaseDetails purchase) async {}

  @override
  Future<void> restorePurchases({String? applicationUserName}) async {}

  @override
  Future<String> countryCode() async => 'US';

  @override
  T getPlatformAddition<T extends InAppPurchasePlatformAddition?>() {
    return null as T;
  }

  void dispose() {
    _purchaseController.close();
  }
}

class FakeAndroidBillingBridge implements AndroidBillingBridge {
  int reconnectCallCount = 0;
  bool subscriptionsSupported = true;
  BillingErrorInfo? probedError;
  Object? reconnectError;

  @override
  Future<void> reconnectBillingClient() async {
    reconnectCallCount++;
    if (reconnectError != null) {
      throw reconnectError!;
    }
  }

  @override
  Future<bool> isSubscriptionsSupported() async => subscriptionsSupported;

  @override
  Future<BillingErrorInfo?> probeBillingError() async => probedError;
}

void main() {
  test(
    'DemoConfig configures only papertrade.pro.monthly as active product',
    () {
      expect(DemoConfig.subscriptionProductIds, <String>{
        'papertrade.pro.monthly',
      });
      expect(DemoConfig.referenceProductIds, <String>[
        'papertrade.pro.monthly',
      ]);
    },
  );

  test('reconnects when BillingClient is initially unavailable and loads configured monthly SKU only', () async {
    final inAppPurchase = FakeInAppPurchase()
      ..availabilityResponses.addAll(<Object>[false, true])
      ..queryResponse = ProductDetailsResponse(
        productDetails: <ProductDetails>[
          ProductDetails(
            id: DemoConfig.monthlyProductId,
            title: 'Pro Monthly',
            description: 'Monthly plan',
            price: '\$4.99',
            rawPrice: 4.99,
            currencyCode: 'USD',
          ),
        ],
        notFoundIDs: <String>[],
      );
    final bridge = FakeAndroidBillingBridge();
    final logs = <String>[];
    final service = InAppPurchasePlayBillingService(
      inAppPurchase: inAppPurchase,
      androidBridge: bridge,
      logger: logs.add,
    );

    addTearDown(inAppPurchase.dispose);
    addTearDown(service.dispose);

    final result = await service.loadProducts(
      DemoConfig.subscriptionProductIds,
    );

    expect(bridge.reconnectCallCount, 1);
    expect(inAppPurchase.isAvailableCallCount, 2);
    expect(inAppPurchase.queriedProductIdSets, <Set<String>>[
      <String>{'papertrade.pro.monthly'},
    ]);
    expect(result.isAvailable, isTrue);
    expect(result.errorMessage, isNull);
    expect(result.products.map((product) => product.id).toList(), <String>[
      DemoConfig.monthlyProductId,
    ]);
    expect(
      logs.any(
        (entry) => entry.contains('became available after reconnection'),
      ),
      isTrue,
    );
  });

  test(
    'remains extensible for additional SKUs and sorts configured SKUs first',
    () async {
      const extraSku = 'papertrade.plus.quarterly';
      final inAppPurchase = FakeInAppPurchase()
        ..availabilityResponses.add(true)
        ..queryResponse = ProductDetailsResponse(
          productDetails: <ProductDetails>[
            ProductDetails(
              id: extraSku,
              title: 'Plus Quarterly',
              description: 'Quarterly plan',
              price: '\$12.99',
              rawPrice: 12.99,
              currencyCode: 'USD',
            ),
            ProductDetails(
              id: DemoConfig.monthlyProductId,
              title: 'Pro Monthly',
              description: 'Monthly plan',
              price: '\$4.99',
              rawPrice: 4.99,
              currencyCode: 'USD',
            ),
          ],
          notFoundIDs: <String>[],
        );
      final service = InAppPurchasePlayBillingService(
        inAppPurchase: inAppPurchase,
        androidBridge: FakeAndroidBillingBridge(),
        logger: (_) {},
      );

      addTearDown(inAppPurchase.dispose);
      addTearDown(service.dispose);

      final result = await service.loadProducts(<String>{
        DemoConfig.monthlyProductId,
        extraSku,
      });

      expect(result.isAvailable, isTrue);
      expect(result.products.map((p) => p.id).toList(), <String>[
        DemoConfig.monthlyProductId,
        extraSku,
      ]);
      expect(result.products.first.periodLabel, 'Monthly');
      expect(result.products.last.periodLabel, 'Subscription');
    },
  );

  test(
    'surfaces PlatformException UNAVAILABLE after reconnect failure',
    () async {
      final inAppPurchase = FakeInAppPurchase()
        ..availabilityResponses.addAll(<Object>[
          PlatformException(
            code: 'UNAVAILABLE',
            message: 'BillingClient is unset. Try reconnecting.',
          ),
          false,
        ]);
      final bridge = FakeAndroidBillingBridge()
        ..reconnectError = PlatformException(
          code: 'UNAVAILABLE',
          message: 'BillingClient is unset. Try reconnecting.',
        );
      final logs = <String>[];
      final service = InAppPurchasePlayBillingService(
        inAppPurchase: inAppPurchase,
        androidBridge: bridge,
        logger: logs.add,
      );

      addTearDown(inAppPurchase.dispose);
      addTearDown(service.dispose);

      final result = await service.loadProducts(
        DemoConfig.subscriptionProductIds,
      );

      expect(bridge.reconnectCallCount, 1);
      expect(result.isAvailable, isFalse);
      expect(result.errorMessage, contains('BillingClient is unset'));
      expect(logs.any((entry) => entry.contains('UNAVAILABLE')), isTrue);
    },
  );

  test(
    'maps probed BILLING_UNAVAILABLE code when Play remains unavailable',
    () async {
      final inAppPurchase = FakeInAppPurchase()
        ..availabilityResponses.addAll(<Object>[false, false]);
      final bridge = FakeAndroidBillingBridge()
        ..probedError = const BillingErrorInfo(
          code: 'restore_purchase_error_code',
          message: 'BillingResponse.billingUnavailable',
        );
      final logs = <String>[];
      final service = InAppPurchasePlayBillingService(
        inAppPurchase: inAppPurchase,
        androidBridge: bridge,
        logger: logs.add,
      );

      addTearDown(inAppPurchase.dispose);
      addTearDown(service.dispose);

      final result = await service.loadProducts(
        DemoConfig.subscriptionProductIds,
      );

      expect(bridge.reconnectCallCount, 1);
      expect(result.isAvailable, isFalse);
      expect(result.errorMessage, contains('BILLING_UNAVAILABLE'));
      expect(
        logs.any(
          (entry) => entry.contains('BillingResponse.billingUnavailable'),
        ),
        isTrue,
      );
    },
  );

  test(
    'reports FEATURE_NOT_SUPPORTED when subscriptions feature check is false',
    () async {
      final inAppPurchase = FakeInAppPurchase()
        ..availabilityResponses.add(true);
      final bridge = FakeAndroidBillingBridge()..subscriptionsSupported = false;
      final service = InAppPurchasePlayBillingService(
        inAppPurchase: inAppPurchase,
        androidBridge: bridge,
        logger: (_) {},
      );

      addTearDown(inAppPurchase.dispose);
      addTearDown(service.dispose);

      final result = await service.loadProducts(
        DemoConfig.subscriptionProductIds,
      );

      expect(result.isAvailable, isFalse);
      expect(result.errorMessage, contains('FEATURE_NOT_SUPPORTED'));
    },
  );

  test('surfaces probed SERVICE_UNAVAILABLE error when queryProductDetails returns empty without error', () async {
    final inAppPurchase = FakeInAppPurchase()
      ..availabilityResponses.add(true)
      ..queryResponse = ProductDetailsResponse(
        productDetails: <ProductDetails>[],
        notFoundIDs: DemoConfig.subscriptionProductIds.toList(),
      );
    final bridge = FakeAndroidBillingBridge()
      ..probedError = const BillingErrorInfo(
        code: 'restore_purchase_error_code',
        message: 'BillingResponse.serviceUnavailable',
      );
    final service = InAppPurchasePlayBillingService(
      inAppPurchase: inAppPurchase,
      androidBridge: bridge,
      logger: (_) {},
    );

    addTearDown(inAppPurchase.dispose);
    addTearDown(service.dispose);

    final result = await service.loadProducts(
      DemoConfig.subscriptionProductIds,
    );

    expect(result.isAvailable, isFalse);
    expect(result.errorMessage, contains('SERVICE_UNAVAILABLE'));
  });

  test('diagnostic logging omits purchase tokens and purchase IDs on purchase stream', () async {
    final inAppPurchase = FakeInAppPurchase();
    final logs = <String>[];
    final service = InAppPurchasePlayBillingService(
      inAppPurchase: inAppPurchase,
      androidBridge: FakeAndroidBillingBridge(),
      logger: logs.add,
    );

    addTearDown(inAppPurchase.dispose);
    addTearDown(service.dispose);

    const secretToken = 'sensitive-play-purchase-token-xyz';
    const secretOrderId = 'GPA.9999-8888-7777-66666';
    final updatesFuture = service.purchaseUpdates.first;

    inAppPurchase.emitPurchaseDetails(<PurchaseDetails>[
      PurchaseDetails(
          purchaseID: secretOrderId,
          productID: DemoConfig.monthlyProductId,
          verificationData: PurchaseVerificationData(
            localVerificationData: secretToken,
            serverVerificationData: secretToken,
            source: 'google_play',
          ),
          transactionDate: '1700000000000',
          status: PurchaseStatus.error,
        )
        ..pendingCompletePurchase = false
        ..error = IAPError(
          source: 'google_play',
          code: 'purchase_error',
          message: 'BillingResponse.userCanceled',
          details: 'User canceled flow',
        ),
    ]);

    final mapped = await updatesFuture;
    expect(mapped.single.verificationToken, secretToken);
    expect(logs, isNotEmpty);
    expect(logs.join('\n'), contains('BillingResponse.userCanceled'));
    expect(logs.join('\n'), contains(DemoConfig.monthlyProductId));
    expect(logs.join('\n'), isNot(contains(secretToken)));
    expect(logs.join('\n'), isNot(contains(secretOrderId)));
  });
}
