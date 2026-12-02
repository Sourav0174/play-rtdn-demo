import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'core/firebase/firebase_bootstrap.dart';
import 'features/auth/presentation/auth_provider.dart';
import 'features/auth/presentation/auth_screen.dart';
import 'features/subscriptions/presentation/home_screen.dart';
import 'features/subscriptions/presentation/subscription_provider.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final bootstrapState = await initializeFirebaseSafely();

  runApp(
    ProviderScope(
      overrides: [firebaseBootstrapProvider.overrideWithValue(bootstrapState)],
      child: const PlayRtdnDemoApp(),
    ),
  );
}

class PlayRtdnDemoApp extends StatelessWidget {
  const PlayRtdnDemoApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Play RTDN Demo',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(seedColor: Colors.teal),
        useMaterial3: true,
      ),
      home: const AuthGate(),
    );
  }
}

/// Routes between [AuthScreen] and [HomeScreen] based on Firebase Auth state.
class AuthGate extends ConsumerWidget {
  const AuthGate({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final authAsync = ref.watch(authStateProvider);
    final currentUser = ref.read(authServiceProvider).currentUser;

    return authAsync.when(
      data: (user) => user != null ? const HomeScreen() : const AuthScreen(),
      loading: () => currentUser != null
          ? const HomeScreen()
          : const Scaffold(body: Center(child: CircularProgressIndicator())),
      error: (_, _) => const AuthScreen(),
    );
  }
}
