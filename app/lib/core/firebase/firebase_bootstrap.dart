import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/foundation.dart';

import '../../firebase_options.dart';
import '../config/demo_config.dart';

/// Result of attempting to initialize Firebase at app startup.
@immutable
class FirebaseBootstrapState {
  const FirebaseBootstrapState({
    required this.isInitialized,
    required this.usingEmulator,
    required this.statusMessage,
  });

  final bool isInitialized;
  final bool usingEmulator;
  final String statusMessage;
}

/// Attempts to initialize Firebase without requiring a linked cloud project.
///
/// When `USE_FIREBASE_EMULATOR=true` is passed via `--dart-define`, synthetic
/// local-only options are used so the app can connect to the Firebase Emulator
/// Suite. Otherwise, default native configuration is attempted and any missing
/// configuration error is captured gracefully so the demo UI still launches.
Future<FirebaseBootstrapState> initializeFirebaseSafely() async {
  try {
    if (Firebase.apps.isEmpty) {
      if (DemoConfig.useFirebaseEmulator) {
        await Firebase.initializeApp(
          options: const FirebaseOptions(
            apiKey: 'demo-api-key',
            appId: '1:000000000000:android:0000000000000000000000',
            messagingSenderId: '000000000000',
            projectId: DemoConfig.demoProjectId,
          ),
        );
      } else {
        await Firebase.initializeApp(
          options: DefaultFirebaseOptions.currentPlatform,
        );
      }
    }

    if (DemoConfig.useFirebaseEmulator) {
      await FirebaseAuth.instance.useAuthEmulator(
        DemoConfig.emulatorHost,
        DemoConfig.authEmulatorPort,
      );
      FirebaseFirestore.instance.useFirestoreEmulator(
        DemoConfig.emulatorHost,
        DemoConfig.firestoreEmulatorPort,
      );
      FirebaseFunctions.instanceFor(region: DemoConfig.functionsRegion)
          .useFunctionsEmulator(
            DemoConfig.emulatorHost,
            DemoConfig.functionsEmulatorPort,
          );
      return const FirebaseBootstrapState(
        isInitialized: true,
        usingEmulator: true,
        statusMessage:
            'Connected to local Firebase Emulator Suite configuration.',
      );
    }

    return const FirebaseBootstrapState(
      isInitialized: true,
      usingEmulator: false,
      statusMessage: 'Firebase initialized with platform configuration.',
    );
  } on FirebaseException catch (error) {
    return FirebaseBootstrapState(
      isInitialized: false,
      usingEmulator: false,
      statusMessage:
          'Firebase not configured yet (${error.code}). Running in offline demo mode.',
    );
  } catch (error) {
    return FirebaseBootstrapState(
      isInitialized: false,
      usingEmulator: false,
      statusMessage:
          'Firebase unavailable ($error). Running in offline demo mode.',
    );
  }
}
