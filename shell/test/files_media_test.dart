import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/media_store.dart';
import 'package:mio_shell/src/window_actions.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory dataDir;
  late Directory mediaDir;
  late InMemoryMediaStore store;
  late MioApi api;

  MioApi build({String platform = 'android'}) {
    store = InMemoryMediaStore(files: mediaDir);
    api = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: platform,
      windowActions: const UnsupportedWindowActions(),
      mediaStore: store,
    )..bindBlobUrlFactory((path) => 'http://127.0.0.1:1/blob?ticket=$path');
    return api;
  }

  setUp(() async {
    dataDir = await Directory.systemTemp.createTemp('mio-media-data');
    mediaDir = await Directory.systemTemp.createTemp('mio-media-fake');
  });

  tearDown(() async {
    await api.shutdown();
    for (final directory in <Directory>[dataDir, mediaDir]) {
      try {
        await directory.delete(recursive: true);
      } on FileSystemException {
        // Ignore leftovers.
      }
    }
  });

  List<Map<String, Object?>> asList(Object? value) =>
      (value! as List).cast<Map<String, Object?>>();

  test('Android exposes pictures and downloads as collections', () async {
    final locations = asList(await build().call('files.locations', <String, dynamic>{}));
    final byName = {for (final entry in locations) entry['name']: entry};

    expect(byName['sandbox']!['kind'], 'directory');
    expect(byName['pictures']!['kind'], 'collection');
    expect(byName['pictures']!['uri'], 'content://media/external/images/media');
    expect(byName['downloads']!['kind'], 'collection');
    expect(byName['downloads']!['uri'], 'content://media/external/downloads');
    // A collection has no path.
    expect(byName['downloads']!['path'], isNull);
  });

  test('Windows has no collections', () async {
    final locations = asList(await build(platform: 'windows').call(
      'files.locations',
      <String, dynamic>{},
    ));
    // Windows may have a Pictures folder, but it is a directory, never a
    // MediaStore collection.
    final pictures = locations.where((entry) => entry['name'] == 'pictures');
    for (final entry in pictures) {
      expect(entry['kind'], 'directory');
    }
    expect(locations.map((entry) => entry['kind']), isNot(contains('collection')));
  });

  test('text round-trips through a collection', () async {
    final files = build();
    await files.call('files.writeText', <String, dynamic>{
      'location': 'downloads',
      'path': 'notes/hello.txt',
      'text': 'collection',
    });

    final text = await files.call('files.readText', <String, dynamic>{
      'location': 'downloads',
      'path': 'notes/hello.txt',
    });
    expect(text, 'collection');
  });

  test('entries carry the uri and mime type', () async {
    final files = build();
    await files.call('files.writeText', <String, dynamic>{
      'location': 'pictures',
      'path': 'shot.png',
      'text': 'x',
    });

    final entries = asList(await files.call('files.list', <String, dynamic>{
      'location': 'pictures',
    }));
    expect(entries.single['name'], 'shot.png');
    expect(entries.single['location'], 'pictures');
    expect(entries.single['type'], 'file');
    expect(entries.single['uri'], isNotNull);
    expect(entries.single['mimeType'], isNotNull);
  });

  test('stat and remove operate on the collection row', () async {
    final files = build();
    await files.call('files.writeText', <String, dynamic>{
      'location': 'downloads',
      'path': 'a.txt',
      'text': 'x',
    });

    final stat = await files.call('files.stat', <String, dynamic>{
      'location': 'downloads',
      'path': 'a.txt',
    }) as Map<String, Object?>;
    expect(stat['type'], 'file');

    expect(await files.call('files.remove', <String, dynamic>{
      'location': 'downloads',
      'path': 'a.txt',
    }), isTrue);
    expect(await files.call('files.remove', <String, dynamic>{
      'location': 'downloads',
      'path': 'a.txt',
    }), isFalse);
    expect(await files.call('files.stat', <String, dynamic>{
      'location': 'downloads',
      'path': 'a.txt',
    }), isNull);
  });

  test('files.url exports the row and mints a ticket URL', () async {
    final files = build();
    await files.call('files.writeText', <String, dynamic>{
      'location': 'pictures',
      'path': 'p.png',
      'text': 'x',
    });

    final result = await files.call('files.url', <String, dynamic>{
      'location': 'pictures',
      'path': 'p.png',
    }) as Map<String, Object?>;
    expect(result['url'], contains('ticket='));
  });

  test('a binary write is staged and committed into the collection', () async {
    final files = build();
    final staged = await files.blobPath('downloads', 'big.bin', forWrite: true);
    expect(File(staged).existsSync(), isFalse);
    await File(staged).writeAsBytes(<int>[1, 2, 3]);

    await files.commitBlobWrite(staged);

    expect(File(staged).existsSync(), isFalse, reason: 'the staging file is dropped');
    final entries = asList(await files.call('files.list', <String, dynamic>{
      'location': 'downloads',
    }));
    expect(entries.single['name'], 'big.bin');
    expect(entries.single['size'], 3);
  });

  test('a binary read exports the row to a staging file', () async {
    final files = build();
    await files.call('files.writeText', <String, dynamic>{
      'location': 'pictures',
      'path': 'read.bin',
      'text': 'abc',
    });

    final staged = await files.blobPath('pictures', 'read.bin', forWrite: false);
    expect(File(staged).readAsStringSync(), 'abc');
  });

  test('a collection refuses paths that are not a name', () async {
    final files = build();
    await expectLater(
      files.call('files.readText', <String, dynamic>{
        'location': 'downloads',
        'path': '../escape.txt',
      }),
      throwsA(anyOf(
        isA<MioApiException>().having((e) => e.code, 'code', 'FS_NOT_FOUND'),
        isA<MioApiException>().having((e) => e.code, 'code', 'FS_FORBIDDEN'),
      )),
    );
  });
}
