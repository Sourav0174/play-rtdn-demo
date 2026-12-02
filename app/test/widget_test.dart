import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:play_rtdn_demo/core/config/demo_config.dart';
import 'package:play_rtdn_demo/core/firebase/firebase_bootstrap.dart';
import 'package:play_rtdn_demo/features/auth/data/auth_service.dart';
import 'package:play_rtdn_demo/features/auth/presentation/auth_provider.dart';
import 'package:play_rtdn_demo/features/subscriptions/presentation/home_screen.dart';
import 'package:play_rtdn_demo/features/subscriptions/presentation/subscription_provider.dart';
import 'package:play_rtdn_demo/main.dart';

import 'subscription_provider_test.dart';

void main() {
  testWidgets(
    'HomeScreen renders signed-in email, subscription plans, entitlement status, and actions',
    (tester) async {
      final billing = FakePlayBillingService();
      final backend = FakeSubscriptionBackendDataSource(
        sharedCallLog: billing.callLog,
      );
      final auth = FakeAuthService(
        initialUser: const AuthUser(
          uid: 'uid-test-1',
          email: 'demo@example.com',
        ),
      );
      addTearDown(() {
        billing.dispose();
        backend.dispose();
        auth.dispose();
      });

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            firebaseBootstrapProvider.overrideWithValue(
              const FirebaseBootstrapState(
                isInitialized: true,
                usingEmulator: true,
                statusMessage: 'Test emulator mode.',
              ),
            ),
            authServiceProvider.overrideWithValue(auth),
            playBillingServiceProvider.overrideWithValue(billing),
            subscriptionBackendProvider.overrideWithValue(backend),
          ],
          child: const PlayRtdnDemoApp(),
        ),
      );

      await tester.pumpAndSettle();

      expect(find.text('Play RTDN Demo'), findsOneWidget);
      expect(find.text('demo@example.com'), findsOneWidget);
      expect(find.text('Sign Out'), findsOneWidget);
      expect(find.text('Subscription Entitlement'), findsOneWidget);
      expect(find.text('Free'), findsOneWidget);
      expect(find.text('Restore Purchases'), findsOneWidget);

      await tester.scrollUntilVisible(
        find.text('Monthly — Pro Monthly'),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pumpAndSettle();

      expect(find.text('Available Subscriptions'), findsOneWidget);
      expect(find.text('Monthly — Pro Monthly'), findsOneWidget);
      expect(find.text('Configured SKUs'), findsOneWidget);
      expect(find.text(DemoConfig.monthlyProductId), findsWidgets);
      expect(find.textContaining('papertrade.pro.yearly'), findsNothing);
      expect(
        find.byKey(const Key('purchase_button_${DemoConfig.monthlyProductId}')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('purchase_button_papertrade.pro.yearly')),
        findsNothing,
      );
    },
  );

  testWidgets(
    'HomeScreen disables purchase and restore actions when unauthenticated',
    (tester) async {
      final billing = FakePlayBillingService();
      final backend = FakeSubscriptionBackendDataSource(
        currentUserId: null,
        sharedCallLog: billing.callLog,
      );
      final auth = FakeAuthService(initialUser: null);
      addTearDown(() {
        billing.dispose();
        backend.dispose();
        auth.dispose();
      });

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            firebaseBootstrapProvider.overrideWithValue(
              const FirebaseBootstrapState(
                isInitialized: true,
                usingEmulator: true,
                statusMessage: 'Test emulator mode.',
              ),
            ),
            authServiceProvider.overrideWithValue(auth),
            playBillingServiceProvider.overrideWithValue(billing),
            subscriptionBackendProvider.overrideWithValue(backend),
          ],
          child: const MaterialApp(home: HomeScreen()),
        ),
      );

      await tester.pumpAndSettle();

      final restoreButton = tester.widget<OutlinedButton>(
        find.byKey(const Key('restore_purchases_button')),
      );
      expect(restoreButton.onPressed, isNull);
      expect(
        find.text(
          'Sign in with Firebase Authentication to purchase or restore subscriptions.',
        ),
        findsOneWidget,
      );

      final monthlyButtonFinder = find.byKey(
        const Key('purchase_button_${DemoConfig.monthlyProductId}'),
      );
      await tester.scrollUntilVisible(
        monthlyButtonFinder,
        200,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pumpAndSettle();

      final monthlyPurchaseButton = tester.widget<FilledButton>(
        monthlyButtonFinder,
      );
      expect(monthlyPurchaseButton.onPressed, isNull);
    },
  );
}
