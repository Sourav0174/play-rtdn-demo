import 'package:flutter/foundation.dart';

/// Store product offering loaded from Google Play Billing.
@immutable
class SubscriptionProduct {
  const SubscriptionProduct({
    required this.id,
    required this.title,
    required this.description,
    required this.price,
    required this.rawPrice,
    required this.currencyCode,
  });

  final String id;
  final String title;
  final String description;
  final String price;
  final double rawPrice;
  final String currencyCode;

  String get periodLabel {
    final normalized = id.toLowerCase();
    if (normalized.endsWith('.monthly')) {
      return 'Monthly';
    }
    if (normalized.endsWith('.yearly') || normalized.endsWith('.annual')) {
      return 'Yearly';
    }
    return 'Subscription';
  }
}
