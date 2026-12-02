import 'package:flutter/foundation.dart';

import 'subscription_state.dart';

/// Explicit UI-facing verification lifecycle phase.
enum VerificationPhase {
  idle('Idle'),
  purchasedLocally('Purchase completed locally'),
  verifying('Server verification pending'),
  verifiedEntitled('Server verified and entitled'),
  verifiedNotEntitled('Server verified but not entitled'),
  failed('Verification failed');

  const VerificationPhase(this.label);
  final String label;
}

/// Lifecycle state for the restore purchases flow.
enum RestorePhase {
  idle('Idle'),
  restoring('Restoring purchases'),
  restored('Restore verified'),
  empty('No existing purchases'),
  failed('Restore failed');

  const RestorePhase(this.label);
  final String label;
}

/// Authoritative server verification result returned by `verifyPlayPurchase` or
/// `restorePlaySubscription`.
@immutable
class ServerVerificationResult {
  const ServerVerificationResult({
    required this.action,
    required this.applied,
    required this.packageName,
    required this.productId,
    required this.status,
    required this.entitled,
    required this.autoRenewing,
    required this.acknowledgementState,
    this.expiryTimeMillis,
    this.verifiedAt,
  });

  factory ServerVerificationResult.fromMap(Map<String, dynamic> map) {
    final rawStatus = (map['status'] as String?) ?? 'UNVERIFIED';
    final parsedStatus = parseSubscriptionStatus(rawStatus);
    final rawAck = map['acknowledgement'];
    final ackState = rawAck is Map
        ? (rawAck['state'] as String?) ?? 'UNKNOWN'
        : 'UNKNOWN';

    return ServerVerificationResult(
      action: (map['action'] as String?) ?? 'verify',
      applied: (map['applied'] as bool?) ?? true,
      packageName: (map['packageName'] as String?) ?? '',
      productId: (map['productId'] as String?) ?? '',
      status: parsedStatus,
      entitled: (map['entitled'] as bool?) ?? false,
      autoRenewing: (map['autoRenewing'] as bool?) ?? false,
      acknowledgementState: ackState,
      expiryTimeMillis: (map['expiryTimeMillis'] as num?)?.toInt(),
      verifiedAt: map['verifiedAt'] as String?,
    );
  }

  final String action;
  final bool applied;
  final String packageName;
  final String productId;
  final SubscriptionStatus status;
  final bool entitled;
  final bool autoRenewing;
  final String acknowledgementState;
  final int? expiryTimeMillis;
  final String? verifiedAt;

  DateTime? get expiresAt => expiryTimeMillis == null
      ? null
      : DateTime.fromMillisecondsSinceEpoch(expiryTimeMillis!, isUtc: true);
}

/// Authoritative entitlement snapshot read from Firestore `subscriptions/{uid}`.
@immutable
class FirestoreEntitlementSnapshot {
  const FirestoreEntitlementSnapshot({
    required this.exists,
    required this.status,
    required this.entitled,
    this.userId,
    this.productId,
    this.basePlanId,
    this.autoRenewing = false,
    this.expiryTimeMillis,
    this.acknowledgementResult,
    this.verifiedAt,
  });

  final bool exists;
  final SubscriptionStatus status;
  final bool entitled;
  final String? userId;
  final String? productId;
  final String? basePlanId;
  final bool autoRenewing;
  final int? expiryTimeMillis;
  final String? acknowledgementResult;
  final String? verifiedAt;

  DateTime? get expiresAt => expiryTimeMillis == null
      ? null
      : DateTime.fromMillisecondsSinceEpoch(expiryTimeMillis!, isUtc: true);
}
