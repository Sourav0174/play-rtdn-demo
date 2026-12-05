// ignore_for_file: subtype_of_sealed_class

import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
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

class _FakeDocumentSnapshot
    implements DocumentSnapshot<Map<String, dynamic>> {
  _FakeDocumentSnapshot({required this.exists, Map<String, dynamic>? data})
    : _snapshotData = data;

  @override
  final bool exists;

  final Map<String, dynamic>? _snapshotData;

  @override
  Map<String, dynamic>? data() => _snapshotData;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeDocumentReference
    implements DocumentReference<Map<String, dynamic>> {
  _FakeDocumentReference(this._firestore);

  final _FakeFirebaseFirestore _firestore;

  @override
  Future<DocumentSnapshot<Map<String, dynamic>>> get([
    GetOptions? options,
  ]) async {
    _firestore.recordedGetOptions.add(options);
    if (_firestore.onGet != null) {
      return _firestore.onGet!(options);
    }
    if (_firestore.nextError != null) {
      throw _firestore.nextError!;
    }
    return _firestore.nextSnapshot;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeCollectionReference
    implements CollectionReference<Map<String, dynamic>> {
  _FakeCollectionReference(this._firestore);

  final _FakeFirebaseFirestore _firestore;

  @override
  DocumentReference<Map<String, dynamic>> doc([String? path]) {
    _firestore.recordedDocIds.add(path);
    return _FakeDocumentReference(_firestore);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeFirebaseFirestore implements FirebaseFirestore {
  final List<String> recordedCollections = <String>[];
  final List<String?> recordedDocIds = <String?>[];
  final List<GetOptions?> recordedGetOptions = <GetOptions?>[];

  DocumentSnapshot<Map<String, dynamic>> nextSnapshot = _FakeDocumentSnapshot(
    exists: false,
  );
  Object? nextError;
  Future<DocumentSnapshot<Map<String, dynamic>>> Function(GetOptions? options)?
  onGet;

  @override
  CollectionReference<Map<String, dynamic>> collection(String collectionPath) {
    recordedCollections.add(collectionPath);
    return _FakeCollectionReference(this);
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

  test('fetchEntitlement uses Source.server and maps Firestore entitlement data', () async {
    final auth = _FakeFirebaseAuth(currentUser: _FakeUser('uid-4'));
    final firestore = _FakeFirebaseFirestore()
      ..nextSnapshot = _FakeDocumentSnapshot(
        exists: true,
        data: <String, dynamic>{
          'productId': DemoConfig.monthlyProductId,
          'basePlanId': 'monthly-base',
          'status': 'ACTIVE',
          'entitled': true,
          'autoRenewing': true,
          'expiryTimeMillis': 1798761600000,
        },
      );
    final dataSource = FirebaseSubscriptionBackendDataSource(
      firebaseInitialized: true,
      auth: auth,
      firestore: firestore,
    );

    final result = await dataSource.fetchEntitlement();

    expect(firestore.recordedCollections, <String>['subscriptions']);
    expect(firestore.recordedDocIds, <String?>['uid-4']);
    expect(firestore.recordedGetOptions, hasLength(1));
    expect(firestore.recordedGetOptions.single?.source, Source.server);
    expect(result, isNotNull);
    expect(result!.exists, isTrue);
    expect(result.userId, 'uid-4');
    expect(result.productId, DemoConfig.monthlyProductId);
    expect(result.basePlanId, 'monthly-base');
    expect(result.status, SubscriptionStatus.active);
    expect(result.entitled, isTrue);
    expect(result.autoRenewing, isTrue);
    expect(result.expiryTimeMillis, 1798761600000);
  });

  test('fetchEntitlement maps Firestore unavailable and deadline-exceeded errors to a friendly network message', () async {
    final auth = _FakeFirebaseAuth(currentUser: _FakeUser('uid-5'));
    final firestore = _FakeFirebaseFirestore();
    final dataSource = FirebaseSubscriptionBackendDataSource(
      firebaseInitialized: true,
      auth: auth,
      firestore: firestore,
    );

    for (final code in <String>['unavailable', 'deadline-exceeded']) {
      firestore.nextError = FirebaseException(
        plugin: 'cloud_firestore',
        code: code,
        message: 'raw internal error for $code',
      );

      await expectLater(
        dataSource.fetchEntitlement,
        throwsA(
          isA<SubscriptionBackendException>()
              .having((e) => e.code, 'code', code)
              .having(
                (e) => e.message,
                'message',
                'Unable to reach the server. Check your internet connection and tap Refresh Status to retry.',
              ),
        ),
      );
    }
  });

  test('fetchEntitlement times out and throws deadline-exceeded network error', () async {
    final auth = _FakeFirebaseAuth(currentUser: _FakeUser('uid-6'));
    final completer = Completer<DocumentSnapshot<Map<String, dynamic>>>();
    final firestore = _FakeFirebaseFirestore()
      ..onGet = (_) => completer.future;
    final dataSource = FirebaseSubscriptionBackendDataSource(
      firebaseInitialized: true,
      auth: auth,
      firestore: firestore,
      entitlementFetchTimeout: const Duration(milliseconds: 20),
    );

    await expectLater(
      dataSource.fetchEntitlement,
      throwsA(
        isA<SubscriptionBackendException>()
            .having((e) => e.code, 'code', 'deadline-exceeded')
            .having(
              (e) => e.message,
              'message',
              'Unable to reach the server. Check your internet connection and tap Refresh Status to retry.',
            ),
      ),
    );
  });

  test('fetchEntitlement preserves other FirebaseException codes and messages', () async {
    final auth = _FakeFirebaseAuth(currentUser: _FakeUser('uid-7'));
    final firestore = _FakeFirebaseFirestore()
      ..nextError = FirebaseException(
        plugin: 'cloud_firestore',
        code: 'permission-denied',
        message: 'Missing or insufficient permissions.',
      );
    final dataSource = FirebaseSubscriptionBackendDataSource(
      firebaseInitialized: true,
      auth: auth,
      firestore: firestore,
    );

    await expectLater(
      dataSource.fetchEntitlement,
      throwsA(
        isA<SubscriptionBackendException>()
            .having((e) => e.code, 'code', 'permission-denied')
            .having(
              (e) => e.message,
              'message',
              'Missing or insufficient permissions.',
            ),
      ),
    );
  });
}
