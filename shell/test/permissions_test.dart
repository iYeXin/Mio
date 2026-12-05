import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/permissions.dart';
import 'package:mio_shell/src/window_actions.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const channel = MethodChannel('mio/runtime');
  final calls = <String>[];

  void handle(Future<Object?> Function(MethodCall call) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      calls.add(call.method);
      return await handler(call);
    });
  }

  setUp(() {
    calls.clear();
    handle((call) async {
      final name = (call.arguments as Map?)?['name'];
      switch (call.method) {
        case 'permissions.status':
          return {'state': name == 'notifications' ? 'granted' : 'denied'};
        case 'permissions.request':
          return {'state': 'permanentlyDenied'};
        case 'permissions.openSettings':
          return null;
      }
      return null;
    });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  MioPermissions broker({
    String platform = 'android',
    Map<String, Object?>? capabilities,
  }) {
    return MioPermissions(
      platformName: platform,
      manifest: AppManifest(
        id: 'dev.mio.perm',
        name: 'Perm',
        version: '1.0.0',
        entry: 'index.html',
        capabilities: capabilities,
      ),
      channel: channel,
    );
  }

  Future<Object?> call(
    MioPermissions permissions,
    String method, [
    Map<String, dynamic> params = const {},
  ]) {
    return permissions.call(method, params);
  }

  test('status reads one permission', () async {
    final permissions = broker();
    final granted = await call(permissions, 'permissions.status', {'name': 'notifications'});
    final denied = await call(permissions, 'permissions.status', {'name': 'media.images'});

    expect(granted, {'state': 'granted'});
    expect(denied, {'state': 'denied'});
  });

  test('status without a name reports every permission', () async {
    final permissions = broker();
    final states = await call(permissions, 'permissions.status') as Map;

    expect(states.keys, containsAll(<String>['notifications', 'media.images', 'media.video', 'media.save']));
    expect(states['notifications'], 'granted');
    expect(states['media.images'], 'denied');
  });

  test('request returns the state the dialog produced', () async {
    final permissions = broker();
    final state = await call(permissions, 'permissions.request', {'name': 'media.video'});

    expect(state, {'state': 'permanentlyDenied'});
    expect(calls, contains('permissions.request'));
  });

  test('a capability graph turns undeclared permissions into notApplicable', () async {
    final permissions = broker(capabilities: const <String, Object?>{});
    final state = await call(permissions, 'permissions.status', {'name': 'notifications'});
    final request = await call(permissions, 'permissions.request', {'name': 'notifications'});

    expect(state, {'state': 'notApplicable'});
    expect(request, {'state': 'notApplicable'});
    // Asking a permission the APK does not declare must not reach the system.
    expect(calls, isEmpty);
  });

  test('media.read decides per type', () async {
    final permissions = broker(
      capabilities: const <String, Object?>{
        'media': <String, Object?>{
          'read': <String>['images'],
        },
      },
    );

    final images = await call(permissions, 'permissions.status', {'name': 'media.images'});
    final video = await call(permissions, 'permissions.status', {'name': 'media.video'});

    expect(images, {'state': 'denied'});
    expect(video, {'state': 'notApplicable'});
    expect(calls, <String>['permissions.status']);
  });

  test('platforms without runtime permissions report notApplicable', () async {
    final permissions = broker(platform: 'windows');

    expect(
      await call(permissions, 'permissions.status', {'name': 'notifications'}),
      {'state': 'notApplicable'},
    );
    await expectLater(
      call(permissions, 'permissions.openSettings'),
      throwsA(isA<MioApiException>().having((error) => error.code, 'code', 'UNSUPPORTED')),
    );
    expect(calls, isEmpty);
  });

  test('rejects an unknown permission name before touching the channel', () async {
    final permissions = broker();

    await expectLater(
      call(permissions, 'permissions.request', {'name': 'camera'}),
      throwsA(isA<MioApiException>().having((error) => error.code, 'code', 'BAD_REQUEST')),
    );
    expect(calls, isEmpty);
  });

  test('a channel failure becomes PERMISSION_FAILED', () async {
    handle((call) async => throw PlatformException(code: 'boom', message: 'no channel'));
    final permissions = broker();

    await expectLater(
      call(permissions, 'permissions.status', {'name': 'notifications'}),
      throwsA(isA<MioApiException>().having((error) => error.code, 'code', 'PERMISSION_FAILED')),
    );
  });

  test('MioApi routes permissions.* through the broker', () async {
    final dataDir = await Directory.systemTemp.createTemp('mio-perm-api');
    final api = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: 'android',
      windowActions: const UnsupportedWindowActions(),
    );
    try {
      final result = await api.call('permissions.status', <String, dynamic>{
        'name': 'notifications',
      });
      expect(result, {'state': 'granted'});
    } finally {
      await api.shutdown();
      await dataDir.delete(recursive: true);
    }
  });
}
