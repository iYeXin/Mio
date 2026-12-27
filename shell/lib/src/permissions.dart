import 'package:flutter/services.dart';

import 'app_manifest.dart';
import 'errors.dart';

/// Runtime permission names a page can ask about.
///
/// Kept deliberately small: each entry maps to one OS permission group, so a
/// page never has to know which Android release split it, and the same name
/// works on a platform that has no runtime permissions.
enum MioPermission {
  notifications('notifications'),
  microphone('microphone'),
  mediaImages('media.images'),
  mediaVideo('media.video'),
  mediaSave('media.save');

  const MioPermission(this.id);

  /// Stable name used over the bridge and in `capabilities`.
  final String id;

  static MioPermission? tryParse(String value) {
    for (final permission in values) {
      if (permission.id == value) return permission;
    }
    return null;
  }
}

/// Outcome of a permission check or request.
enum PermissionState {
  granted,

  /// Android 14+ lets the user share only selected photos/videos. The app may
  /// access those items, but not the whole library until the user grants full
  /// access (by calling [MioPermissions.request] again).
  limited,

  /// The user said no; asking again still shows the system dialog.
  denied,

  /// The user said no with "don't ask again"; only the settings screen can
  /// change it. Android does not expose this directly, so it is inferred from
  /// the system refusing to show the dialog again.
  permanentlyDenied,

  /// This app was built without the capability, or the platform has no runtime
  /// permissions. Asking would be a no-op, so no dialog is shown.
  notApplicable;

  String get id => name;
}

/// Single entry point for runtime permissions.
///
/// Everything that needs a permission goes through here instead of each feature
/// keeping its own `requestPermissions` bookkeeping: one queue, one state
/// vocabulary, and one place that knows the capability graph the APK was built
/// with.
class MioPermissions {
  MioPermissions({
    required this.platformName,
    required this.manifest,
    MethodChannel? channel,
  }) : _channel = channel ?? const MethodChannel('mio/runtime');

  final String platformName;
  final AppManifest manifest;
  final MethodChannel _channel;

  /// Whether the app was built with the capability that needs [permission].
  ///
  /// A build that pruned the permission away must not show a dialog that can
  /// never be granted, so this short-circuits to `notApplicable`.
  bool declared(MioPermission permission) {
    switch (permission) {
      case MioPermission.notifications:
        return manifest.capabilityEnabled('notifications');
      case MioPermission.microphone:
        return manifest.capabilityEnabled('microphone');
      case MioPermission.mediaImages:
        return manifest.mediaReadIncludes('images');
      case MioPermission.mediaVideo:
        return manifest.mediaReadIncludes('video');
      case MioPermission.mediaSave:
        return manifest.mediaSaveEnabled;
    }
  }

  /// Same checks as the `permissions.*` bridge methods, usable inside the shell
  /// (for example when WebView asks for audio-capture access).
  Future<PermissionState> status(MioPermission permission) => _status(permission);

  Future<PermissionState> request(MioPermission permission) => _request(permission);

  Future<void> openSettings() async {
    await _openSettings();
  }

  Future<Object?> call(String method, Map<String, dynamic> params) async {
    switch (method) {
      case 'permissions.status':
        final requested = params['name'];
        if (requested == null) {
          final states = <String, Object?>{};
          for (final permission in MioPermission.values) {
            states[permission.id] = (await _status(permission)).id;
          }
          return states;
        }
        return <String, Object?>{'state': (await _status(_parse(requested))).id};
      case 'permissions.request':
        return <String, Object?>{'state': (await _request(_parse(params['name']))).id};
      case 'permissions.openSettings':
        return await _openSettings();
      default:
        throw MioApiException(
          'METHOD_NOT_FOUND',
          'Unknown permission method: $method',
        );
    }
  }

  MioPermission _parse(Object? value) {
    final name = value is String ? value : '';
    final permission = MioPermission.tryParse(name);
    if (permission == null) {
      throw MioApiException(
        'BAD_REQUEST',
        'Unknown permission: "$name" '
            '(expected ${MioPermission.values.map((entry) => entry.id).join(", ")})',
      );
    }
    return permission;
  }

  Future<PermissionState> _status(MioPermission permission) async {
    if (platformName != 'android' || !declared(permission)) {
      return PermissionState.notApplicable;
    }
    try {
      final result = await _channel.invokeMapMethod<String, Object?>(
        'permissions.status',
        {'name': permission.id},
      );
      return _state(result?['state']);
    } on PlatformException catch (error) {
      throw MioApiException(
        'PERMISSION_FAILED',
        error.message ?? 'Could not read ${permission.id}',
        {'code': error.code},
      );
    }
  }

  Future<PermissionState> _request(MioPermission permission) async {
    if (platformName != 'android' || !declared(permission)) {
      return PermissionState.notApplicable;
    }
    try {
      final result = await _channel.invokeMapMethod<String, Object?>(
        'permissions.request',
        {'name': permission.id},
      );
      return _state(result?['state']);
    } on PlatformException catch (error) {
      throw MioApiException(
        'PERMISSION_FAILED',
        error.message ?? 'Could not request ${permission.id}',
        {'code': error.code},
      );
    }
  }

  Future<Object?> _openSettings() async {
    if (platformName != 'android') {
      throw MioApiException(
        'UNSUPPORTED',
        'permission settings are only available on Android',
      );
    }
    try {
      await _channel.invokeMethod<void>('permissions.openSettings');
      return null;
    } on PlatformException catch (error) {
      throw MioApiException(
        'PERMISSION_FAILED',
        error.message ?? 'Could not open the app settings',
        {'code': error.code},
      );
    }
  }

  PermissionState _state(Object? value) {
    switch (value) {
      case 'granted':
        return PermissionState.granted;
      case 'limited':
        return PermissionState.limited;
      case 'denied':
        return PermissionState.denied;
      case 'permanentlyDenied':
        return PermissionState.permanentlyDenied;
      case 'notApplicable':
        return PermissionState.notApplicable;
      default:
        // Silently treating a malformed platform answer as "no permission
        // needed" would let apps continue into a guaranteed failure.
        throw MioApiException(
          'PERMISSION_FAILED',
          'Unexpected permission state from Android: ${value ?? 'missing'}',
        );
    }
  }
}
