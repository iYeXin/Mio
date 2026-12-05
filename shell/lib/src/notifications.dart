import 'package:flutter_local_notifications/flutter_local_notifications.dart';

import 'app_manifest.dart';
import 'errors.dart';

/// The notification operations the shell needs.
///
/// Kept behind an interface so the plugin stays at the boundary: the shell's
/// behaviour (permission prompt, denial event, progress layout) is unit-testable
/// without a platform channel.
abstract interface class NotificationBackend {
  /// Loads the plugin and its channels; safe to call repeatedly.
  Future<void> ensureInitialized();

  /// Whether the OS currently lets the app post notifications.
  Future<bool?> areEnabled();

  /// Shows the runtime permission prompt; null when the platform has none.
  Future<bool?> requestPermission();

  Future<void> show(
    int id,
    String title,
    String body, {
    bool progress = false,
    int max = 100,
    int value = 0,
  });

  Future<void> cancel(int id);
}

/// `flutter_local_notifications` implementation.
///
/// The plugin owns channel creation, the runtime permission dialog and the
/// progress layout, which used to be ~200 lines of hand-written Kotlin.
class FlutterNotificationBackend implements NotificationBackend {
  FlutterNotificationBackend([FlutterLocalNotificationsPlugin? plugin])
      : _plugin = plugin ?? FlutterLocalNotificationsPlugin();

  final FlutterLocalNotificationsPlugin _plugin;
  Future<void>? _ready;

  static const String _channelId = 'mio';
  static const String _progressChannelId = 'mio.progress';

  @override
  Future<void> ensureInitialized() {
    return _ready ??= () async {
      await _plugin.initialize(
        const InitializationSettings(
          android: AndroidInitializationSettings(MioNotifications.icon),
        ),
      );
    }();
  }

  AndroidFlutterLocalNotificationsPlugin? get _android =>
      _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();

  @override
  Future<bool?> areEnabled() async => await _android?.areNotificationsEnabled();

  @override
  Future<bool?> requestPermission() async =>
      await _android?.requestNotificationsPermission();

  @override
  Future<void> show(
    int id,
    String title,
    String body, {
    bool progress = false,
    int max = 100,
    int value = 0,
  }) {
    final android = progress
        ? AndroidNotificationDetails(
            _progressChannelId,
            'Background progress',
            channelDescription: 'Ongoing transfers and long tasks',
            importance: Importance.low,
            priority: Priority.low,
            showProgress: true,
            maxProgress: max,
            progress: value,
            ongoing: true,
            onlyAlertOnce: true,
            autoCancel: false,
          )
        : const AndroidNotificationDetails(
            _channelId,
            'Mio',
            channelDescription: 'Notifications posted by the app',
            importance: Importance.defaultImportance,
            priority: Priority.defaultPriority,
            autoCancel: true,
          );
    return _plugin.show(id, title, body, NotificationDetails(android: android));
  }

  @override
  Future<void> cancel(int id) => _plugin.cancel(id);
}

/// `notify.*` over the shell's notification backend.
class MioNotifications {
  MioNotifications({
    required this.platformName,
    required this.manifest,
    required this.emit,
    NotificationBackend? backend,
  }) : _backend = backend ?? FlutterNotificationBackend();

  /// Drawable in `android/app/src/main/res/drawable`; Android resolves it by
  /// name, so it must not be renamed without updating this constant.
  static const String icon = 'ic_mio_notification';

  final String platformName;
  final AppManifest manifest;
  final void Function(String name, Object? data) emit;
  final NotificationBackend _backend;

  Future<Object?> call(String method, Map<String, dynamic> params) async {
    switch (method) {
      case 'notify.send':
        return await _send(params);
      case 'notify.progress':
        return await _progress(params);
      case 'notify.cancel':
        return await _cancel(params);
      default:
        throw MioApiException(
          'METHOD_NOT_FOUND',
          'Unknown Mio notification method: $method',
        );
    }
  }

  Future<Object?> _send(Map<String, dynamic> params) async {
    _requireAndroid();
    _requireCapability();
    final id = _int(params['id']) ?? 4001;
    final title = _string(params['title']) ?? 'Mio';
    final body = _string(params['body']) ?? '';

    await _backend.ensureInitialized();
    final requested = await _ensurePermission();
    if (requested == _PermissionOutcome.denied) {
      // The page asked for a notification and the user said no; there is no
      // call left to fail, so report it as an event.
      emit('notify.denied', <String, Object?>{'id': id});
      return <String, Object?>{'id': id, 'requested': true};
    }
    await _backend.show(id, title, body);
    return <String, Object?>{'id': id, if (requested == _PermissionOutcome.granted) 'requested': true};
  }

  Future<Object?> _progress(Map<String, dynamic> params) async {
    _requireAndroid();
    _requireCapability();
    final id = _int(params['id']) ?? 4002;
    final title = _string(params['title']) ?? manifest.name;
    final text = _string(params['text']) ?? '';
    final value = _int(params['progress']) ?? 0;
    final max = _int(params['max']) ?? 100;

    await _backend.ensureInitialized();
    final requested = await _ensurePermission();
    if (requested == _PermissionOutcome.denied) {
      // Progress is a loop: the next call retries once the user allows it, so
      // this one only reports that a prompt was shown.
      return <String, Object?>{'id': id, 'requested': true};
    }
    await _backend.show(id, title, text, progress: true, max: max, value: value);
    return <String, Object?>{'id': id, if (requested == _PermissionOutcome.granted) 'requested': true};
  }

  Future<Object?> _cancel(Map<String, dynamic> params) async {
    _requireAndroid();
    final id = _int(params['id']) ?? 4001;
    await _backend.ensureInitialized();
    await _backend.cancel(id);
    return <String, Object?>{'cancelled': true};
  }

  /// Returns whether a prompt was needed and, if so, how it ended.
  Future<_PermissionOutcome> _ensurePermission() async {
    final enabled = await _backend.areEnabled();
    if (enabled != false) return _PermissionOutcome.alreadyAllowed;
    final granted = await _backend.requestPermission();
    return granted == true ? _PermissionOutcome.granted : _PermissionOutcome.denied;
  }

  void _requireAndroid() {
    if (platformName != 'android') {
      throw MioApiException(
        'UNSUPPORTED',
        'notifications are only available on Android (running on $platformName)',
      );
    }
  }

  /// A build without the capability has no POST_NOTIFICATIONS entry, so asking
  /// would silently do nothing; fail loudly instead, like `foreground.start`.
  void _requireCapability() {
    if (!manifest.capabilityEnabled('notifications')) {
      throw MioApiException(
        'FORBIDDEN',
        'The app did not declare capabilities.notifications in mio.config.json',
      );
    }
  }

  String? _string(Object? value) =>
      value is String && value.isNotEmpty ? value : null;

  int? _int(Object? value) => value is num ? value.toInt() : null;
}

enum _PermissionOutcome { alreadyAllowed, granted, denied }
