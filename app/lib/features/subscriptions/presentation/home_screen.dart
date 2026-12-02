import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/config/demo_config.dart';
import '../../auth/presentation/auth_provider.dart';
import '../domain/subscription_product.dart';
import '../domain/subscription_verification.dart';
import 'subscription_provider.dart';

class HomeScreen extends ConsumerStatefulWidget {
  const HomeScreen({super.key});

  @override
  ConsumerState<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends ConsumerState<HomeScreen> {
  @override
  void initState() {
    super.initState();
    Future.microtask(() {
      if (mounted) {
        ref.read(subscriptionProvider.notifier).initialize();
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final bootstrap = ref.watch(firebaseBootstrapProvider);
    final authAsync = ref.watch(authStateProvider);
    final authAction = ref.watch(authControllerProvider);
    final currentUser =
        authAsync.value ?? ref.read(authServiceProvider).currentUser;
    final isAuthenticated = bootstrap.isInitialized && currentUser != null;

    final subscription = ref.watch(subscriptionProvider);
    final notifier = ref.read(subscriptionProvider.notifier);
    final theme = Theme.of(context);

    return Scaffold(
      appBar: AppBar(
        title: const Text('Play RTDN Demo'),
        actions: [
          if (currentUser != null)
            TextButton.icon(
              key: const Key('sign_out_button'),
              onPressed: authAction.isLoading
                  ? null
                  : () => ref.read(authControllerProvider.notifier).signOut(),
              icon: const Icon(Icons.logout),
              label: const Text('Sign Out'),
            ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          _SectionCard(
            title: 'Account',
            icon: Icons.person_outline,
            children: [
              _InfoRow(
                label: 'Signed In',
                value:
                    currentUser?.email ??
                    (currentUser != null ? currentUser.uid : 'Not signed in'),
              ),
              if (currentUser != null)
                _InfoRow(label: 'UID', value: currentUser.uid),
              if (!isAuthenticated) ...[
                const SizedBox(height: 8),
                const _ErrorBanner(
                  message: 'Sign in with Firebase Authentication to purchase or restore subscriptions.',
                ),
              ],
            ],
          ),
          const SizedBox(height: 12),
          _SectionCard(
            title: 'Subscription Entitlement',
            icon: Icons.workspace_premium_outlined,
            children: [
              _InfoRow(label: 'Membership', value: subscription.tier.label),
              _InfoRow(label: 'Play Status', value: subscription.status.label),
              _InfoRow(
                label: 'Entitled',
                value: subscription.isEntitled ? 'Yes' : 'No',
              ),
              _InfoRow(
                label: 'Product',
                value: subscription.activeProductId ?? 'None',
              ),
              if (subscription.basePlanId != null)
                _InfoRow(label: 'Base Plan', value: subscription.basePlanId!),
              _InfoRow(
                label: 'Expires (UTC)',
                value: _formatUtcDate(subscription.expiresAt),
              ),
              _InfoRow(
                label: 'Source',
                value: subscription.entitlementSource.label,
              ),
              _InfoRow(
                label: 'Verification',
                value: subscription.verificationPhase.label,
              ),
              const SizedBox(height: 8),
              Text(
                subscription.verificationMessage ?? subscription.statusMessage,
                style: theme.textTheme.bodyMedium?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
              if (subscription.errorMessage != null) ...[
                const SizedBox(height: 8),
                _ErrorBanner(message: subscription.errorMessage!),
              ],
              const SizedBox(height: 12),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  FilledButton.tonalIcon(
                    onPressed: !isAuthenticated || subscription.isLoading
                        ? null
                        : notifier.refreshEntitlement,
                    icon: subscription.isLoading
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.refresh),
                    label: const Text('Refresh Status'),
                  ),
                  OutlinedButton.icon(
                    key: const Key('restore_purchases_button'),
                    onPressed:
                        !isAuthenticated ||
                            subscription.isLoading ||
                            subscription.restorePhase == RestorePhase.restoring
                        ? null
                        : notifier.restorePurchases,
                    icon: const Icon(Icons.restore),
                    label: const Text('Restore Purchases'),
                  ),
                ],
              ),
              if (subscription.restorePhase != RestorePhase.idle) ...[
                const SizedBox(height: 10),
                _InfoRow(
                  label: 'Restore State',
                  value: subscription.restorePhase.label,
                ),
                if (subscription.restoreMessage != null)
                  Text(
                    subscription.restoreMessage!,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
              ],
            ],
          ),
          const SizedBox(height: 12),
          _SectionCard(
            title: 'Available Subscriptions',
            icon: Icons.shopping_bag_outlined,
            children: [
              if (subscription.isLoadingProducts)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 12),
                  child: Center(child: CircularProgressIndicator()),
                )
              else if (subscription.products.isEmpty) ...[
                Text(
                  subscription.productsError ?? 'Store products unavailable. Run on Android with Play Billing configured.',
                  style: theme.textTheme.bodyMedium?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 8),
                TextButton.icon(
                  onPressed: notifier.loadProducts,
                  icon: const Icon(Icons.refresh),
                  label: const Text('Reload Subscriptions'),
                ),
              ] else ...[
                for (final product in subscription.products)
                  _ProductTile(
                    product: product,
                    isDisabled:
                        !isAuthenticated ||
                        subscription.purchasingProductId == product.id ||
                        subscription.verificationPhase ==
                            VerificationPhase.verifying,
                    onPurchase: () => notifier.purchaseProduct(product.id),
                  ),
              ],
            ],
          ),
          const SizedBox(height: 12),
          _SectionCard(
            title: 'Firebase & Package Config',
            icon: Icons.cloud_outlined,
            children: [
              _InfoRow(
                label: 'Firebase',
                value: bootstrap.isInitialized ? 'Initialized' : 'Offline demo',
              ),
              _InfoRow(
                label: 'Emulator',
                value: bootstrap.usingEmulator ? 'Enabled' : 'Disabled',
              ),
              const _InfoRow(
                label: 'Package',
                value: DemoConfig.referencePackageName,
              ),
              _InfoRow(
                label: 'Configured SKUs',
                value: DemoConfig.referenceProductIds.join(', '),
              ),
            ],
          ),
        ],
      ),
    );
  }

  static String _formatUtcDate(DateTime? dateTime) {
    if (dateTime == null) {
      return 'N/A';
    }
    return dateTime.toUtc().toIso8601String();
  }
}

class _ProductTile extends StatelessWidget {
  const _ProductTile({
    required this.product,
    required this.isDisabled,
    required this.onPurchase,
  });

  final SubscriptionProduct product;
  final bool isDisabled;
  final VoidCallback onPurchase;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: DecoratedBox(
        decoration: BoxDecoration(
          border: Border.all(color: theme.colorScheme.outlineVariant),
          borderRadius: BorderRadius.circular(10),
        ),
        child: ListTile(
          title: Text('${product.periodLabel} — ${product.title}'),
          subtitle: Text(
            '${product.id}\n${product.description}',
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
          trailing: FilledButton(
            key: Key('purchase_button_${product.id}'),
            onPressed: isDisabled ? null : onPurchase,
            child: Text(product.price),
          ),
        ),
      ),
    );
  }
}

class _ErrorBanner extends StatelessWidget {
  const _ErrorBanner({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: theme.colorScheme.errorContainer,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        message,
        style: theme.textTheme.bodySmall?.copyWith(
          color: theme.colorScheme.onErrorContainer,
        ),
      ),
    );
  }
}

class _SectionCard extends StatelessWidget {
  const _SectionCard({
    required this.title,
    required this.icon,
    required this.children,
  });

  final String title;
  final IconData icon;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(icon, color: theme.colorScheme.primary),
                const SizedBox(width: 8),
                Text(title, style: theme.textTheme.titleMedium),
              ],
            ),
            const Divider(height: 20),
            ...children,
          ],
        ),
      ),
    );
  }
}

class _InfoRow extends StatelessWidget {
  const _InfoRow({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 112,
            child: Text(
              label,
              style: theme.textTheme.bodyMedium?.copyWith(
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          Expanded(child: Text(value, style: theme.textTheme.bodyMedium)),
        ],
      ),
    );
  }
}
