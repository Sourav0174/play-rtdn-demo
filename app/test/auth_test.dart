import 'dart:async';

import 'package:firebase_auth/firebase_auth.dart';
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

class _FakeFirebaseAuth implements FirebaseAuth {
  Object? nextSignInError;
  Object? nextCreateUserError;

  @override
  Future<UserCredential> signInWithEmailAndPassword({
    required String email,
    required String password,
  }) async {
    if (nextSignInError != null) {
      throw nextSignInError!;
    }
    throw UnimplementedError();
  }

  @override
  Future<UserCredential> createUserWithEmailAndPassword({
    required String email,
    required String password,
  }) async {
    if (nextCreateUserError != null) {
      throw nextCreateUserError!;
    }
    throw UnimplementedError();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _ConfigurableAuthService extends FakeAuthService {
  Future<AuthUser> Function({required String email, required String password})?
  onSignIn;
  Future<AuthUser> Function({required String email, required String password})?
  onCreateUser;

  int signInAttempts = 0;
  int createUserAttempts = 0;

  @override
  Future<AuthUser> signInWithEmailAndPassword({
    required String email,
    required String password,
  }) {
    signInAttempts += 1;
    if (onSignIn != null) {
      return onSignIn!(email: email, password: password);
    }
    return super.signInWithEmailAndPassword(email: email, password: password);
  }

  @override
  Future<AuthUser> createUserWithEmailAndPassword({
    required String email,
    required String password,
  }) {
    createUserAttempts += 1;
    if (onCreateUser != null) {
      return onCreateUser!(email: email, password: password);
    }
    return super.createUserWithEmailAndPassword(
      email: email,
      password: password,
    );
  }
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

  test(
    'FirebaseAuthService maps invalid-login-credentials and email-not-found to generic invalid-credentials message',
    () async {
      final firebaseAuth = _FakeFirebaseAuth();
      final service = FirebaseAuthService(
        firebaseInitialized: true,
        auth: firebaseAuth,
      );

      for (final code in <String>[
        'invalid-login-credentials',
        'email-not-found',
        'user-not-found',
        'wrong-password',
        'invalid-credential',
      ]) {
        firebaseAuth.nextSignInError = FirebaseAuthException(code: code);
        await expectLater(
          () => service.signInWithEmailAndPassword(
            email: 'alice@example.com',
            password: 'secret',
          ),
          throwsA(
            isA<AuthFailure>()
                .having((e) => e.code, 'code', code)
                .having(
                  (e) => e.message,
                  'message',
                  'Invalid email or password.',
                ),
          ),
        );
      }

      firebaseAuth.nextCreateUserError = FirebaseAuthException(
        code: 'email-already-in-use',
      );
      await expectLater(
        () => service.createUserWithEmailAndPassword(
          email: 'alice@example.com',
          password: 'secret',
        ),
        throwsA(
          isA<AuthFailure>()
              .having((e) => e.code, 'code', 'email-already-in-use')
              .having(
                (e) => e.message,
                'message',
                'An account already exists with this email address.',
              ),
        ),
      );
    },
  );

  test(
    'AuthController ignores duplicate submit calls while an authentication request is in flight',
    () async {
      final auth = _ConfigurableAuthService();
      final completer = Completer<AuthUser>();
      auth.onSignIn = ({required String email, required String password}) {
        return completer.future;
      };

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

      final firstSubmit = controller.submit(
        email: 'alice@example.com',
        password: 'password123',
      );
      expect(container.read(authControllerProvider).isLoading, isTrue);
      expect(auth.signInAttempts, 1);

      final duplicateSubmit = await controller.submit(
        email: 'alice@example.com',
        password: 'password123',
      );
      expect(duplicateSubmit, isFalse);
      expect(auth.signInAttempts, 1);

      completer.completeError(
        const AuthFailure(
          code: 'invalid-credential',
          message: 'Invalid email or password.',
        ),
      );
      expect(await firstSubmit, isFalse);

      final state = container.read(authControllerProvider);
      expect(state.isLoading, isFalse);
      expect(state.errorMessage, 'Invalid email or password.');
    },
  );

  testWidgets(
    'AuthScreen displays "Signing in..." and "Creating account..." alongside the loading indicator',
    (tester) async {
      final auth = _ConfigurableAuthService();
      final billing = FakePlayBillingService();
      final backend = FakeSubscriptionBackendDataSource(
        sharedCallLog: billing.callLog,
      );
      addTearDown(() {
        auth.dispose();
        billing.dispose();
        backend.dispose();
      });

      final signInCompleter = Completer<AuthUser>();
      auth.onSignIn = ({required String email, required String password}) {
        return signInCompleter.future;
      };

      final createCompleter = Completer<AuthUser>();
      auth.onCreateUser = ({required String email, required String password}) {
        return createCompleter.future;
      };

      await tester.pumpWidget(
        buildAuthGateApp(auth: auth, billing: billing, backend: backend),
      );
      await tester.pumpAndSettle();

      await tester.enterText(
        find.byKey(const Key('auth_email_field')),
        'alice@example.com',
      );
      await tester.enterText(
        find.byKey(const Key('auth_password_field')),
        'password123',
      );
      await tester.tap(find.byKey(const Key('auth_submit_button')));
      await tester.pump();

      expect(find.text('Signing in...'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);

      signInCompleter.completeError(
        const AuthFailure(
          code: 'invalid-credential',
          message: 'Invalid email or password.',
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Signing in...'), findsNothing);
      expect(find.text('Invalid email or password.'), findsOneWidget);

      // Switch to Create Account mode and verify registration loading label.
      await tester.tap(find.byKey(const Key('auth_mode_toggle_button')));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('auth_submit_button')));
      await tester.pump();

      expect(find.text('Creating account...'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);

      createCompleter.completeError(
        const AuthFailure(
          code: 'email-already-in-use',
          message: 'An account already exists with this email address.',
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Creating account...'), findsNothing);
      expect(
        find.text('An account already exists with this email address.'),
        findsOneWidget,
      );
    },
  );
}
