import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';

/// Minimal authenticated user identity exposed to the app.
@immutable
class AuthUser {
  const AuthUser({required this.uid, this.email});

  final String uid;
  final String? email;
}

/// User-facing authentication error mapped from Firebase Auth failures.
class AuthFailure implements Exception {
  const AuthFailure({required this.code, required this.message});

  final String code;
  final String message;

  @override
  String toString() => 'AuthFailure($code): $message';
}

/// Abstraction over Firebase Authentication for testability.
abstract class AuthService {
  Stream<AuthUser?> authStateChanges();

  AuthUser? get currentUser;

  Future<AuthUser> signInWithEmailAndPassword({
    required String email,
    required String password,
  });

  Future<AuthUser> createUserWithEmailAndPassword({
    required String email,
    required String password,
  });

  Future<void> signOut();
}

/// Firebase Authentication implementation backed by `FirebaseAuth`.
class FirebaseAuthService implements AuthService {
  FirebaseAuthService({required this.firebaseInitialized, FirebaseAuth? auth})
    : _authOverride = auth;

  final bool firebaseInitialized;
  final FirebaseAuth? _authOverride;

  FirebaseAuth get _auth => _authOverride ?? FirebaseAuth.instance;

  @override
  Stream<AuthUser?> authStateChanges() {
    if (!firebaseInitialized) {
      return Stream<AuthUser?>.value(null);
    }
    return _auth.authStateChanges().map(_mapUser);
  }

  @override
  AuthUser? get currentUser {
    if (!firebaseInitialized) {
      return null;
    }
    return _mapUser(_auth.currentUser);
  }

  @override
  Future<AuthUser> signInWithEmailAndPassword({
    required String email,
    required String password,
  }) async {
    _ensureInitialized();
    try {
      final credential = await _auth.signInWithEmailAndPassword(
        email: email.trim(),
        password: password,
      );
      final user = _mapUser(credential.user);
      if (user == null) {
        throw const AuthFailure(
          code: 'missing-user',
          message: 'Sign-in succeeded but no user profile was returned.',
        );
      }
      return user;
    } on FirebaseAuthException catch (error) {
      throw _mapAuthException(error);
    } on FirebaseException catch (error) {
      throw AuthFailure(
        code: error.code,
        message:
            'Authentication service error (${error.code}). Please try again.',
      );
    } catch (error) {
      if (error is AuthFailure) {
        rethrow;
      }
      throw const AuthFailure(
        code: 'unknown',
        message: 'Unable to sign in right now. Please try again.',
      );
    }
  }

  @override
  Future<AuthUser> createUserWithEmailAndPassword({
    required String email,
    required String password,
  }) async {
    _ensureInitialized();
    try {
      final credential = await _auth.createUserWithEmailAndPassword(
        email: email.trim(),
        password: password,
      );
      final user = _mapUser(credential.user);
      if (user == null) {
        throw const AuthFailure(
          code: 'missing-user',
          message:
              'Account creation succeeded but no user profile was returned.',
        );
      }
      return user;
    } on FirebaseAuthException catch (error) {
      throw _mapAuthException(error);
    } on FirebaseException catch (error) {
      throw AuthFailure(
        code: error.code,
        message:
            'Authentication service error (${error.code}). Please try again.',
      );
    } catch (error) {
      if (error is AuthFailure) {
        rethrow;
      }
      throw const AuthFailure(
        code: 'unknown',
        message: 'Unable to create account right now. Please try again.',
      );
    }
  }

  @override
  Future<void> signOut() async {
    _ensureInitialized();
    try {
      await _auth.signOut();
    } on FirebaseException catch (error) {
      throw AuthFailure(
        code: error.code,
        message: 'Unable to sign out (${error.code}). Please try again.',
      );
    }
  }

  void _ensureInitialized() {
    if (!firebaseInitialized) {
      throw const AuthFailure(
        code: 'firebase-uninitialized',
        message: 'Firebase is not initialized. Configure Firebase or run with Emulator Suite.',
      );
    }
  }

  static AuthUser? _mapUser(User? user) {
    if (user == null) {
      return null;
    }
    return AuthUser(uid: user.uid, email: user.email);
  }

  static AuthFailure _mapAuthException(FirebaseAuthException error) {
    final message = switch (error.code) {
      'invalid-email' => 'Please enter a valid email address.',
      'user-disabled' => 'This account has been disabled.',
      'user-not-found' ||
      'wrong-password' ||
      'invalid-credential' ||
      'invalid-login-credentials' ||
      'email-not-found' => 'Invalid email or password.',
      'email-already-in-use' =>
        'An account already exists with this email address.',
      'weak-password' => 'Password is too weak. Use at least 6 characters.',
      'too-many-requests' =>
        'Too many attempts. Please wait a moment and try again.',
      'network-request-failed' =>
        'Network error. Check your connection and try again.',
      'operation-not-allowed' =>
        'Email/password sign-in is not enabled for this Firebase project.',
      _ => 'Authentication failed (${error.code}). Please try again.',
    };
    return AuthFailure(code: error.code, message: message);
  }
}
