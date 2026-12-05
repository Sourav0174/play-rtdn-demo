import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';

import '../../../core/config/demo_config.dart';
import '../domain/subscription_state.dart';
import '../domain/subscription_verification.dart';

/// Typed error surfaced by backend verification or entitlement operations.
class SubscriptionBackendException implements Exception {
  const SubscriptionBackendException({
    required this.code,
    required this.message,
  });

  final String code;
  final String message;

  @override
  String toString() => 'SubscriptionBackendException($code): $message';
}

/// Abstraction over Firebase Auth, Cloud Functions callables, and Firestore
/// entitlement reads/streams.
abstract class SubscriptionBackendDataSource {
  bool get isAvailable;

  String? get currentUserId;

  Future<FirestoreEntitlementSnapshot?> fetchEntitlement();

  Stream<FirestoreEntitlementSnapshot?> watchEntitlement();

  Future<ServerVerificationResult> verifyPlayPurchase({
    required String productId,
    required String purchaseToken,
  });

  Future<ServerVerificationResult> restorePlaySubscription({
    required String purchaseToken,
    String? productId,
  });
}

/// Firebase implementation communicating with `verifyPlayPurchase`,
/// `restorePlaySubscription`, and Firestore `subscriptions/{uid}`.
class FirebaseSubscriptionBackendDataSource
    implements SubscriptionBackendDataSource {
  FirebaseSubscriptionBackendDataSource({
    required this.firebaseInitialized,
    FirebaseAuth? auth,
    FirebaseFirestore? firestore,
    FirebaseFunctions? functions,
    this.entitlementFetchTimeout = _defaultEntitlementFetchTimeout,
  }) : _authOverride = auth,
       _firestoreOverride = firestore,
       _functionsOverride = functions;

  static const Duration _verificationCallableTimeout = Duration(seconds: 90);
  static const Duration _defaultEntitlementFetchTimeout = Duration(seconds: 10);
  static const String _networkRefreshErrorMessage =
      'Unable to reach the server. Check your internet connection and tap Refresh Status to retry.';

  final bool firebaseInitialized;
  final FirebaseAuth? _authOverride;
  final FirebaseFirestore? _firestoreOverride;
  final FirebaseFunctions? _functionsOverride;
  final Duration entitlementFetchTimeout;

  FirebaseAuth get _auth => _authOverride ?? FirebaseAuth.instance;
  FirebaseFirestore get _firestore =>
      _firestoreOverride ?? FirebaseFirestore.instance;
  FirebaseFunctions get _functions =>
      _functionsOverride ??
      FirebaseFunctions.instanceFor(region: DemoConfig.functionsRegion);

  @override
  bool get isAvailable => firebaseInitialized;

  @override
  String? get currentUserId {
    if (!firebaseInitialized) {
      return null;
    }
    return _auth.currentUser?.uid;
  }

  @override
  Future<FirestoreEntitlementSnapshot?> fetchEntitlement() async {
    final uid = currentUserId;
    if (uid == null) {
      return null;
    }

    try {
      final snapshot = await _firestore
          .collection('subscriptions')
          .doc(uid)
          .get(const GetOptions(source: Source.server))
          .timeout(entitlementFetchTimeout);
      return _snapshotToEntitlement(uid, snapshot);
    } on TimeoutException {
      throw const SubscriptionBackendException(
        code: 'deadline-exceeded',
        message: _networkRefreshErrorMessage,
      );
    } on FirebaseException catch (error) {
      if (error.code == 'unavailable' || error.code == 'deadline-exceeded') {
        throw SubscriptionBackendException(
          code: error.code,
          message: _networkRefreshErrorMessage,
        );
      }
      throw SubscriptionBackendException(
        code: error.code,
        message: error.message ?? 'Unable to read Firestore subscription.',
      );
    }
  }

  @override
  Stream<FirestoreEntitlementSnapshot?> watchEntitlement() {
    if (!firebaseInitialized) {
      return Stream<FirestoreEntitlementSnapshot?>.value(null);
    }

    return _auth.authStateChanges().asyncExpand((user) {
      if (user == null) {
        return Stream<FirestoreEntitlementSnapshot?>.value(null);
      }

      return _firestore
          .collection('subscriptions')
          .doc(user.uid)
          .snapshots()
          .map((snap) => _snapshotToEntitlement(user.uid, snap));
    });
  }

  @override
  Future<ServerVerificationResult> verifyPlayPurchase({
    required String productId,
    required String purchaseToken,
  }) {
    return _invokeVerificationCallable(
      callableName: 'verifyPlayPurchase',
      payload: <String, dynamic>{
        'productId': productId,
        'purchaseToken': purchaseToken,
      },
    );
  }

  @override
  Future<ServerVerificationResult> restorePlaySubscription({
    required String purchaseToken,
    String? productId,
  }) {
    // Omit productId when null so the backend resolves the authoritative SKU
    // directly from Google Play's subscriptionsv2 response.
    final payload = <String, dynamic>{
      'purchaseToken': purchaseToken,
      if (productId != null && productId.trim().isNotEmpty)
        'productId': productId.trim(),
    };

    return _invokeVerificationCallable(
      callableName: 'restorePlaySubscription',
      payload: payload,
    );
  }

  Future<ServerVerificationResult> _invokeVerificationCallable({
    required String callableName,
    required Map<String, dynamic> payload,
  }) async {
    if (!firebaseInitialized) {
      throw const SubscriptionBackendException(
        code: 'firebase-uninitialized',
        message: 'Firebase is not initialized. Configure Firebase or run with Emulator Suite.',
      );
    }

    if (_auth.currentUser == null) {
      throw const SubscriptionBackendException(
        code: 'unauthenticated',
        message:
            'Sign in with Firebase Authentication before verifying purchases.',
      );
    }

    try {
      final callable = _functions.httpsCallable(
        callableName,
        options: HttpsCallableOptions(timeout: _verificationCallableTimeout),
      );
      final response = await callable.call<Map<String, dynamic>>(payload);
      final data = Map<String, dynamic>.from(response.data as Map);
      return ServerVerificationResult.fromMap(data);
    } on FirebaseFunctionsException catch (error) {
      throw SubscriptionBackendException(
        code: error.code,
        message: error.message ?? 'Server verification failed (${error.code}).',
      );
    } on FirebaseException catch (error) {
      throw SubscriptionBackendException(
        code: error.code,
        message:
            error.message ?? 'Verification request failed (${error.code}).',
      );
    } catch (error) {
      throw SubscriptionBackendException(
        code: 'internal',
        message: 'Unexpected error calling $callableName: $error',
      );
    }
  }

  static FirestoreEntitlementSnapshot _snapshotToEntitlement(
    String uid,
    DocumentSnapshot<Map<String, dynamic>> snapshot,
  ) {
    final data = snapshot.data();
    if (!snapshot.exists || data == null) {
      return FirestoreEntitlementSnapshot(
        exists: false,
        status: SubscriptionStatus.unverified,
        entitled: false,
        userId: uid,
      );
    }

    final rawStatus = (data['status'] as String?) ?? 'UNVERIFIED';
    final status = parseSubscriptionStatus(rawStatus);
    final entitled =
        (data['entitled'] as bool?) ??
        (status == SubscriptionStatus.active ||
            status == SubscriptionStatus.inGracePeriod);

    return FirestoreEntitlementSnapshot(
      exists: true,
      userId: uid,
      productId: data['productId'] as String?,
      basePlanId: data['basePlanId'] as String?,
      status: status,
      entitled: entitled,
      autoRenewing: (data['autoRenewing'] as bool?) ?? false,
      expiryTimeMillis: (data['expiryTimeMillis'] as num?)?.toInt(),
      acknowledgementResult: data['acknowledgementResult'] as String?,
      verifiedAt: data['verifiedAt'] as String?,
    );
  }
}
