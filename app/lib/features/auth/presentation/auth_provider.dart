import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../subscriptions/presentation/subscription_provider.dart';
import '../data/auth_service.dart';

/// Injectable Firebase Authentication service provider.
final authServiceProvider = Provider<AuthService>((ref) {
  final bootstrap = ref.watch(firebaseBootstrapProvider);
  return FirebaseAuthService(firebaseInitialized: bootstrap.isInitialized);
});

/// Live stream of the currently authenticated user (`null` when signed out).
final authStateProvider = StreamProvider<AuthUser?>((ref) {
  final authService = ref.watch(authServiceProvider);
  return authService.authStateChanges();
});

/// Immutable UI state for login, registration, and sign-out operations.
@immutable
class AuthActionState {
  const AuthActionState({
    this.isLoading = false,
    this.isCreateAccount = false,
    this.errorMessage,
  });

  final bool isLoading;
  final bool isCreateAccount;
  final String? errorMessage;

  AuthActionState copyWith({
    bool? isLoading,
    bool? isCreateAccount,
    String? errorMessage,
    bool clearErrorMessage = false,
  }) {
    return AuthActionState(
      isLoading: isLoading ?? this.isLoading,
      isCreateAccount: isCreateAccount ?? this.isCreateAccount,
      errorMessage: clearErrorMessage
          ? null
          : (errorMessage ?? this.errorMessage),
    );
  }
}

/// Manages email/password sign-in, account creation, and sign-out.
final authControllerProvider =
    NotifierProvider<AuthController, AuthActionState>(AuthController.new);

class AuthController extends Notifier<AuthActionState> {
  static final RegExp _emailPattern = RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$');

  @override
  AuthActionState build() {
    return const AuthActionState();
  }

  static String? validateEmail(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) {
      return 'Email is required.';
    }
    if (!_emailPattern.hasMatch(trimmed)) {
      return 'Enter a valid email address.';
    }
    return null;
  }

  static String? validatePassword(String? value) {
    final password = value ?? '';
    if (password.isEmpty) {
      return 'Password is required.';
    }
    if (password.length < 6) {
      return 'Password must be at least 6 characters.';
    }
    return null;
  }

  void toggleMode() {
    state = state.copyWith(
      isCreateAccount: !state.isCreateAccount,
      clearErrorMessage: true,
    );
  }

  void clearError() {
    if (state.errorMessage != null) {
      state = state.copyWith(clearErrorMessage: true);
    }
  }

  Future<bool> submit({required String email, required String password}) async {
    if (state.isLoading) {
      return false;
    }

    final emailError = validateEmail(email);
    if (emailError != null) {
      state = state.copyWith(errorMessage: emailError);
      return false;
    }

    final passwordError = validatePassword(password);
    if (passwordError != null) {
      state = state.copyWith(errorMessage: passwordError);
      return false;
    }

    state = state.copyWith(isLoading: true, clearErrorMessage: true);
    final authService = ref.read(authServiceProvider);

    try {
      if (state.isCreateAccount) {
        await authService.createUserWithEmailAndPassword(
          email: email.trim(),
          password: password,
        );
      } else {
        await authService.signInWithEmailAndPassword(
          email: email.trim(),
          password: password,
        );
      }
      state = state.copyWith(isLoading: false, clearErrorMessage: true);
      return true;
    } on AuthFailure catch (failure) {
      state = state.copyWith(isLoading: false, errorMessage: failure.message);
      return false;
    } catch (_) {
      state = state.copyWith(
        isLoading: false,
        errorMessage: 'Authentication failed. Please try again.',
      );
      return false;
    }
  }

  Future<void> signOut() async {
    state = state.copyWith(isLoading: true, clearErrorMessage: true);
    final authService = ref.read(authServiceProvider);

    try {
      await authService.signOut();
      state = state.copyWith(isLoading: false, clearErrorMessage: true);
    } on AuthFailure catch (failure) {
      state = state.copyWith(isLoading: false, errorMessage: failure.message);
    } catch (_) {
      state = state.copyWith(
        isLoading: false,
        errorMessage: 'Unable to sign out. Please try again.',
      );
    }
  }
}
