import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/window_actions.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory dataDir;
  MioApi? active;

  MioApi createApi({String platformName = 'windows'}) {
    return active = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: platformName,
      windowActions: const UnsupportedWindowActions(),
    );
  }

  setUp(() async {
    dataDir = await Directory.systemTemp.createTemp('mio-dialog');
  });

  tearDown(() async {
    await active?.shutdown();
    active = null;
    try {
      await dataDir.delete(recursive: true);
    } on FileSystemException {
      // Ignore leftovers.
    }
  });

  Matcher codeIs(String code) =>
      throwsA(isA<MioApiException>().having((error) => error.code, 'code', code));

  group('Android has no writable path', () {
    test('dialog.saveFile reports UNSUPPORTED instead of an internal error', () async {
      final api = createApi(platformName: 'android');
      await expectLater(
        api.call('dialog.saveFile', <String, dynamic>{'suggestedName': 'a.txt'}),
        codeIs('UNSUPPORTED'),
      );
    });

    test('dialog.openDirectory reports UNSUPPORTED instead of a content:// URI', () async {
      final api = createApi(platformName: 'android');
      await expectLater(api.call('dialog.openDirectory', const <String, dynamic>{}),
          codeIs('UNSUPPORTED'));
    });
  });

  group('dialog.saveBytes', () {
    test('rejects missing data', () async {
      final api = createApi();
      await expectLater(
        api.call('dialog.saveBytes', <String, dynamic>{'suggestedName': 'a.txt'}),
        codeIs('BAD_REQUEST'),
      );
    });

    test('rejects invalid base64', () async {
      final api = createApi();
      await expectLater(
        api.call('dialog.saveBytes', <String, dynamic>{
          'suggestedName': 'a.txt',
          'data': 'not base64!!',
        }),
        codeIs('BAD_REQUEST'),
      );
    });

    test('reports DIALOG_FAILED when the platform picker is unavailable', () async {
      // The test host has no file_picker plugin: the point is that the failure
      // is a MioError with a symbolic code, not a raw UnimplementedError.
      final api = createApi();
      await expectLater(
        api.call('dialog.saveBytes', <String, dynamic>{
          'suggestedName': 'a.txt',
          'data': base64Encode(utf8.encode('hello')),
        }),
        codeIs('DIALOG_FAILED'),
      );
    });
  });

  group('app.paths', () {
    test('is usable on every platform', () async {
      for (final platform in <String>['windows', 'android']) {
        final api = createApi(platformName: platform);
        final paths = await api.call('app.paths', const <String, dynamic>{}) as Map;
        expect(paths['app'], isA<String>());
        expect(paths['data'], isA<String>());
        // Android has no user home; the external app directory may be missing
        // when the host has no path_provider plugin.
        if (platform == 'android') {
          expect(paths['external'], anyOf(isNull, isA<String>()));
        }
        await api.shutdown();
        active = null;
      }
    });
  });

  group('platform guards', () {
    test('notify.send is Android only', () async {
      final api = createApi();
      await expectLater(
        api.call('notify.send', <String, dynamic>{'title': 'hi'}),
        codeIs('UNSUPPORTED'),
      );
    });

    test('storage.status is Android only', () async {
      final api = createApi();
      await expectLater(
        api.call('storage.status', <String, dynamic>{'type': 'images'}),
        codeIs('UNSUPPORTED'),
      );
    });
  });
}
