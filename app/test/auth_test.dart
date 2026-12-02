import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:play_rtdn_demo/core/firebase/firebase_bootstrap.dart';
import 'package:play_rtdn_demo/features/auth/data/auth_service.dart';
import 'package:play_rtdn_demo/features/auth/presentation/auth_provider.dart';
import 'package:play_rtdn_demo/features/subscriptions/presentation/subscription_provider.dart';
import 'package:play_rtdn_demo/main.dart';

import 'subscription_provider_test.dart';

Widget buildAuthGateApp({
  required FakeAuthService auth,
  required FakePlayBillingService billing,
  required FakeSubscriptionBackendDataSource backend,
}) {
  return ProviderScope(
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
  );
}

void main() {
  test('AuthController handles successful login, registration, invalid credentials, and sign-out', () async {
    final auth = FakeAuthService();
    final container = ProviderContainer(
      overrides: [
        firebaseBootstrapProvider.overrideWithValue(
          const FirebaseBootstrapState(
            isInitialized: true,
            usingEmulator: true,
            statusMessage: 'Test emulator mode.',
          ),
        ),
        authServiceProvider.overrideWithValue(auth),
      ],
    );
    addTearDown(() {
      container.dispose();
      auth.dispose();
    });

    final controller = container.read(authControllerProvider.notifier);

    // Invalid credentials error
    auth.signInError = const AuthFailure(
      code: 'invalid-credential',
      message: 'Invalid email or password.',
    );
    final failedLogin = await controller.submit(
      email: 'alice@example.com',
      password: 'wrong-password',
    );
    expect(failedLogin, isFalse);
    expect(
      container.read(authControllerProvider).errorMessage,
      'Invalid email or password.',
    );
    expect(auth.currentUser, isNull);

    // Successful login
    auth.signInError = null;
    final loggedIn = await controller.submit(
      email: 'alice@example.com',
      password: 'password123',
    );
    expect(loggedIn, isTrue);
    expect(auth.signedInEmails, <String>['alice@example.com']);
    expect(auth.currentUser?.email, 'alice@example.com');
    expect(container.read(authControllerProvider).errorMessage, isNull);

    // Sign-out
    await controller.signOut();
    expect(auth.signOutCount, 1);
    expect(auth.currentUser, isNull);

    // Successful registration
    controller.toggleMode();
    expect(container.read(authControllerProvider).isCreateAccount, isTrue);

    final registered = await controller.submit(
      email: 'bob@example.com',
      password: 'password456',
    );
    expect(registered, isTrue);
    expect(auth.registeredEmails, <String>['bob@example.com']);
    expect(auth.currentUser?.email, 'bob@example.com');
  });

  testWidgets(
    'AuthGate navigates between AuthScreen and HomeScreen across login, registration, and sign-out',
    (tester) async {
      final auth = FakeAuthService();
      final billing = FakePlayBillingService();
      final backend = FakeSubscriptionBackendDataSource(
        sharedCallLog: billing.callLog,
      );
      addTearDown(() {
        auth.dispose();
        billing.dispose();
        backend.dispose();
      });

      await tester.pumpWidget(
        buildAuthGateApp(auth: auth, billing: billing, backend: backend),
      );
      await tester.pumpAndSettle();

      // Initially signed out -> AuthScreen shown.
      expect(find.byKey(const Key('auth_email_field')), findsOneWidget);
      expect(find.text('Sign In'), findsWidgets);

      // Invalid credentials displays friendly error.
      auth.signInError = const AuthFailure(
        code: 'wrong-password',
        message: 'Invalid email or password.',
      );
      await tester.enterText(
        find.byKey(const Key('auth_email_field')),
        'user@example.com',
      );
      await tester.enterText(
        find.byKey(const Key('auth_password_field')),
        'secret123',
      );
      await tester.tap(find.byKey(const Key('auth_submit_button')));
      await tester.pumpAndSettle();

      expect(find.text('Invalid email or password.'), findsOneWidget);
      expect(find.byKey(const Key('auth_email_field')), findsOneWidget);

      // Valid login routes to HomeScreen and displays user email.
      auth.signInError = null;
      await tester.tap(find.byKey(const Key('auth_submit_button')));
      await tester.pumpAndSettle();

      expect(find.text('Subscription Entitlement'), findsOneWidget);
      expect(find.text('user@example.com'), findsOneWidget);

      // Sign Out routes back to AuthScreen.
      await tester.tap(find.byKey(const Key('sign_out_button')));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('auth_email_field')), findsOneWidget);

      // Toggle to Create Account and register a new user.
      await tester.tap(find.byKey(const Key('auth_mode_toggle_button')));
      await tester.pumpAndSettle();

      expect(find.text('Create Account'), findsWidgets);
      await tester.enterText(
        find.byKey(const Key('auth_email_field')),
        'newuser@example.com',
      );
      await tester.enterText(
        find.byKey(const Key('auth_password_field')),
        'password789',
      );
      await tester.tap(find.byKey(const Key('auth_submit_button')));
      await tester.pumpAndSettle();

      expect(find.text('Subscription Entitlement'), findsOneWidget);
      expect(find.text('newuser@example.com'), findsOneWidget);
      expect(auth.registeredEmails, <String>['newuser@example.com']);
    },
  );
}
