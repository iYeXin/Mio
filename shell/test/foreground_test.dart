import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/device_api.dart';
import 'package:mio_shell/src/errors.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('mio/runtime');
  final calls = <MethodCall>[];
  late Directory dataDir;

  void installMock(Future<Object?> Function(MethodCall call) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      return await handler(call);
    });
  }

  AppManifest manifest({bool declared = true, String type = 'dataSync'}) {
    return AppManifest(
      id: 'dev.mio.foreground',
      name: 'Foreground Test',
      version: '1.0.0',
      entry: 'index.html',
      foregroundService: declared,
      foregroundType: type,
    );
  }

  MioDeviceApi api({
    String platform = 'android',
    AppManifest? app,
  }) {
    return MioDeviceApi(
      platformName: platform,
      manifest: app ?? manifest(),
      dataDir: dataDir,
    );
  }

  setUp(() async {
    calls.clear();
    dataDir = await Directory.systemTemp.createTemp('mio-foreground');
  });

  tearDown(() async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
    try {
      await dataDir.delete(recursive: true);
    } on FileSystemException {
      // Best effort.
    }
  });

  test('non-Android start is UNSUPPORTED before checking the declaration', () async {
    await expectLater(
      api(platform: 'windows', app: manifest(declared: false)).call(
        'foreground.start',
        <String, dynamic>{},
      ),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'UNSUPPORTED'),
      ),
    );
    expect(calls, isEmpty);
  });

  test('Android without the config gate is FORBIDDEN and touches no platform channel', () async {
    await expectLater(
      api(app: manifest(declared: false)).call(
        'foreground.start',
        <String, dynamic>{},
      ),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'FORBIDDEN'),
      ),
    );
    expect(calls, isEmpty);
  });

  test('start forwards the configured service type and stop/info match the platform state', () async {
    installMock((call) async {
      switch (call.method) {
        case 'foreground.start':
          return <String, Object?>{'running': true, 'requested': true};
        case 'foreground.stop':
          return null;
        case 'foreground.isRunning':
          return <String, Object?>{'running': true};
      }
      return null;
    });
    final device = api(app: manifest(type: 'mediaPlayback'));

    final started = await device.call('foreground.start', <String, dynamic>{
      'title': 'Exporting',
      'text': '3 of 10',
    }) as Map<String, Object?>;
    expect(started['running'], isTrue);
    final startCall = calls.single;
    expect(startCall.method, 'foreground.start');
    final args = startCall.arguments! as Map<Object?, Object?>;
    expect(args['title'], 'Exporting');
    expect(args['text'], '3 of 10');
    expect(args['type'], 'mediaPlayback');

    final info = await device.call('foreground.info', <String, dynamic>{})
        as Map<String, Object?>;
    expect(info, <String, Object?>{
      'supported': true,
      'declared': true,
      'running': true,
    });

    final stopped = await device.call('foreground.stop', <String, dynamic>{})
        as Map<String, Object?>;
    expect(stopped['running'], isFalse);
    expect(calls.last.method, 'foreground.stop');
  });

  test('platform start/stop failures become FOREGROUND_FAILED', () async {
    installMock((call) async {
      if (call.method == 'foreground.start') {
        throw PlatformException(
          code: 'foreground_failed',
          message: 'Background activity start is restricted',
        );
      }
      throw PlatformException(code: 'foreground_failed', message: 'stop failed');
    });
    final device = api();
    await expectLater(
      device.call('foreground.start', <String, dynamic>{}),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'FOREGROUND_FAILED')
            .having((error) => error.message, 'message', contains('restricted')),
      ),
    );
    await expectLater(
      device.call('foreground.stop', <String, dynamic>{}),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'FOREGROUND_FAILED'),
      ),
    );
  });

  test('info reports unsupported on non-Android', () async {
    final info = await api(platform: 'windows').call(
      'foreground.info',
      <String, dynamic>{},
    ) as Map<String, Object?>;
    expect(info['supported'], isFalse);
    expect(info['running'], isFalse);
    expect(calls, isEmpty);
  });
}
