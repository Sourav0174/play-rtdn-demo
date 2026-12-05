import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:play_rtdn_demo/core/config/demo_config.dart';
import 'package:play_rtdn_demo/features/subscriptions/data/subscription_backend_datasource.dart';
import 'package:play_rtdn_demo/features/subscriptions/domain/subscription_state.dart';

class _FakeUser implements User {
  _FakeUser(this.uid);

  @override
  final String uid;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeFirebaseAuth implements FirebaseAuth {
  _FakeFirebaseAuth({this.currentUser});

  @override
  User? currentUser;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeHttpsCallableResult<T> implements HttpsCallableResult<T> {
  _FakeHttpsCallableResult(this.data);

  @override
  final T data;
}

class _FakeHttpsCallable implements HttpsCallable {
  _FakeHttpsCallable({required this.onCall});

  final Future<dynamic> Function(dynamic parameters) onCall;

  @override
  Future<HttpsCallableResult<T>> call<T>([dynamic parameters]) async {
    final result = await onCall(parameters);
    return _FakeHttpsCallableResult<T>(result as T);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeFirebaseFunctions implements FirebaseFunctions {
  final List<String> callableNames = <String>[];
  final List<HttpsCallableOptions?> callableOptions = <HttpsCallableOptions?>[];
  final List<dynamic> payloads = <dynamic>[];

  Object? nextError;
  Map<String, dynamic> nextResponse = <String, dynamic>{
    'action': 'verify',
    'applied': true,
    'packageName': DemoConfig.referencePackageName,
    'productId': DemoConfig.monthlyProductId,
    'status': 'ACTIVE',
    'entitled': true,
    'autoRenewing': true,
    'acknowledgement': <String, dynamic>{'state': 'ACKNOWLEDGED'},
    'expiryTimeMillis': 1798761600000,
    'verifiedAt': '2026-12-05T00:00:00.000Z',
  };

  @override
  HttpsCallable httpsCallable(String name, {HttpsCallableOptions? options}) {
    callableNames.add(name);
    callableOptions.add(options);
    return _FakeHttpsCallable(
      onCall: (parameters) async {
        payloads.add(parameters);
        if (nextError != null) {
          throw nextError!;
        }
        return nextResponse;
      },
    );
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  test('verifyPlayPurchase configures 90-second HttpsCallableOptions timeout and preserves payload/response', () async {
    final auth = _FakeFirebaseAuth(currentUser: _FakeUser('uid-1'));
    final functions = _FakeFirebaseFunctions();
    final dataSource = FirebaseSubscriptionBackendDataSource(
      firebaseInitialized: true,
      auth: auth,
      functions: functions,
    );

    final result = await dataSource.verifyPlayPurchase(
      productId: DemoConfig.monthlyProductId,
      purchaseToken: 'token-abc-123',
    );

    expect(functions.callableNames, <String>['verifyPlayPurchase']);
    expect(
      functions.callableOptions.single?.timeout,
      const Duration(seconds: 90),
    );
    expect(functions.payloads.single, <String, dynamic>{
      'productId': DemoConfig.monthlyProductId,
      'purchaseToken': 'token-abc-123',
    });
    expect(result.action, 'verify');
    expect(result.entitled, isTrue);
    expect(result.status, SubscriptionStatus.active);
    expect(result.acknowledgementState, 'ACKNOWLEDGED');
  });

  test('restorePlaySubscription configures 90-second HttpsCallableOptions timeout and omits empty productId', () async {
    final auth = _FakeFirebaseAuth(currentUser: _FakeUser('uid-2'));
    final functions = _FakeFirebaseFunctions()
      ..nextResponse = <String, dynamic>{
        'action': 'restore',
        'applied': true,
        'packageName': DemoConfig.referencePackageName,
        'productId': DemoConfig.monthlyProductId,
        'status': 'ACTIVE',
        'entitled': true,
        'autoRenewing': true,
        'acknowledgement': <String, dynamic>{'state': 'ACKNOWLEDGED'},
      };
    final dataSource = FirebaseSubscriptionBackendDataSource(
      firebaseInitialized: true,
      auth: auth,
      functions: functions,
    );

    final result = await dataSource.restorePlaySubscription(
      purchaseToken: 'restore-token-456',
    );

    expect(functions.callableNames, <String>['restorePlaySubscription']);
    expect(
      functions.callableOptions.single?.timeout,
      const Duration(seconds: 90),
    );
    expect(functions.payloads.single, <String, dynamic>{
      'purchaseToken': 'restore-token-456',
    });
    expect(result.action, 'restore');
    expect(result.entitled, isTrue);
  });

  test('preserves FirebaseFunctionsException error mapping and auth guards', () async {
    final auth = _FakeFirebaseAuth(currentUser: null);
    final functions = _FakeFirebaseFunctions();
    final dataSource = FirebaseSubscriptionBackendDataSource(
      firebaseInitialized: true,
      auth: auth,
      functions: functions,
    );

    await expectLater(
      () => dataSource.verifyPlayPurchase(
        productId: DemoConfig.monthlyProductId,
        purchaseToken: 'token-abc-123',
      ),
      throwsA(
        isA<SubscriptionBackendException>().having(
          (e) => e.code,
          'code',
          'unauthenticated',
        ),
      ),
    );

    auth.currentUser = _FakeUser('uid-3');
    functions.nextError = FirebaseFunctionsException(
      message: 'Service temporarily unavailable',
      code: 'unavailable',
    );

    await expectLater(
      () => dataSource.restorePlaySubscription(purchaseToken: 'token-abc-123'),
      throwsA(
        isA<SubscriptionBackendException>()
            .having((e) => e.code, 'code', 'unavailable')
            .having((e) => e.message, 'message', 'Service temporarily unavailable'),
      ),
    );
  });
}
