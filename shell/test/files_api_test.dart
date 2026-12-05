import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/known_folders.dart';
import 'package:mio_shell/src/media_store.dart';
import 'package:mio_shell/src/window_actions.dart';

class FakeKnownFolders implements KnownFolders {
  FakeKnownFolders(this.paths);

  final Map<String, String> paths;

  @override
  String? path(String name) => paths[name];
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory dataDir;
  late Directory downloads;
  late MioApi api;

  MioApi build({String platform = 'windows', MediaStoreClient? mediaStore}) {
    api = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: platform,
      windowActions: const UnsupportedWindowActions(),
      knownFolders: FakeKnownFolders(<String, String>{'downloads': downloads.path}),
      mediaStore: mediaStore,
    )..bindBlobUrlFactory((path) => Uri.parse('http://127.0.0.1:1/blob?ticket=$path').toString());
    return api;
  }

  setUp(() async {
    dataDir = await Directory.systemTemp.createTemp('mio-files-data');
    downloads = await Directory.systemTemp.createTemp('mio-files-dl');
  });

  tearDown(() async {
    await api.shutdown();
    for (final directory in <Directory>[dataDir, downloads]) {
      try {
        await directory.delete(recursive: true);
      } on FileSystemException {
        // Ignore leftovers.
      }
    }
  });

  test('files.locations lists the sandbox and the known folders', () async {
    final locations = (await build().call('files.locations', <String, dynamic>{}) as List)
        .cast<Map<String, Object?>>();
    final names = locations.map((entry) => entry['name']).toList();

    expect(names.first, 'sandbox');
    expect(names, contains('downloads'));
    final download = locations.firstWhere((entry) => entry['name'] == 'downloads');
    expect(download['kind'], 'directory');
    expect(download['path'], downloads.path);
    expect(download['writable'], isTrue);
  });

  test('files round-trips text through a known folder', () async {
    final files = build();

    await files.call('files.writeText', <String, dynamic>{
      'location': 'downloads',
      'path': 'reports/q1.txt',
      'text': 'income',
    });
    expect(File('${downloads.path}${Platform.pathSeparator}reports${Platform.pathSeparator}q1.txt').existsSync(), isTrue);

    final text = await files.call('files.readText', <String, dynamic>{
      'location': 'downloads',
      'path': 'reports/q1.txt',
    });
    expect(text, 'income');

    final entries = (await files.call('files.list', <String, dynamic>{
      'location': 'downloads',
      'path': 'reports',
    }) as List)
        .cast<Map<String, Object?>>();
    expect(entries.single['name'], 'q1.txt');
    expect(entries.single['location'], 'downloads');
    // Paths stay relative to the location root, so they can be passed straight
    // back to files.readText.
    expect(entries.single['path'], 'reports/q1.txt');

    final stat = await files.call('files.stat', <String, dynamic>{
      'location': 'downloads',
      'path': 'reports/q1.txt',
    }) as Map<String, Object?>;
    expect(stat['type'], 'file');

    final removed = await files.call('files.remove', <String, dynamic>{
      'location': 'downloads',
      'path': 'reports/q1.txt',
    });
    expect(removed, isTrue);
    expect(await files.call('files.remove', <String, dynamic>{
      'location': 'downloads',
      'path': 'reports/q1.txt',
    }), isFalse);
  });

  test('files.url mints a ticket URL for a location file', () async {
    final files = build();
    await files.call('files.writeText', <String, dynamic>{
      'location': 'downloads',
      'path': 'a.txt',
      'text': 'x',
    });

    final result = await files.call('files.url', <String, dynamic>{
      'location': 'downloads',
      'path': 'a.txt',
    }) as Map<String, Object?>;
    expect(result['url'], contains('ticket='));
  });

  test('unknown locations are reported, not silently treated as the sandbox', () async {
    final files = build();
    await expectLater(
      files.call('files.readText', <String, dynamic>{
        'location': 'nowhere',
        'path': 'a.txt',
      }),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'NOT_FOUND')),
    );
  });

  test('a location cannot be used to read outside itself', () async {
    final files = build();
    await expectLater(
      files.call('files.readText', <String, dynamic>{
        'location': 'downloads',
        'path': '../escape.txt',
      }),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'FS_FORBIDDEN')),
    );
  });

  test('missing files inside a location report FS_NOT_FOUND', () async {
    final files = build();
    await expectLater(
      files.call('files.readText', <String, dynamic>{
        'location': 'downloads',
        'path': 'nope.txt',
      }),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'FS_NOT_FOUND')),
    );
    expect(
      await files.call('files.stat', <String, dynamic>{
        'location': 'downloads',
        'path': 'nope.txt',
      }),
      isNull,
    );
  });

  test('files.attach turns an absolute path into a location', () async {
    final files = build();
    final attached = await files.call('files.attach', <String, dynamic>{
      'path': downloads.path,
    }) as Map<String, Object?>;
    expect(attached['name'], 'attached-1');

    await files.call('files.writeText', <String, dynamic>{
      'location': 'attached-1',
      'path': 'attached.txt',
      'text': 'ok',
    });
    expect(File('${downloads.path}${Platform.pathSeparator}attached.txt').existsSync(), isTrue);
  });

  test('Android without a media store has only the sandbox and refuses attach', () async {
    final files = build(
      platform: 'android',
      mediaStore: InMemoryMediaStore(supported: false),
    );
    final locations = (await files.call('files.locations', <String, dynamic>{}) as List)
        .cast<Map<String, Object?>>();
    expect(locations.map((entry) => entry['name']), <String>['sandbox']);

    await expectLater(
      files.call('files.attach', <String, dynamic>{'path': downloads.path}),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'UNSUPPORTED')),
    );
  });
}
