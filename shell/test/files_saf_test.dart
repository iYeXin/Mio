import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/media_store.dart';
import 'package:mio_shell/src/window_actions.dart';

/// A SAF double backed by the in-memory collection store.
class FakeSaf implements SafStore {
  FakeSaf({Directory? files}) : inner = InMemoryMediaStore(files: files);

  final InMemoryMediaStore inner;

  bool granted = false;
  String? grantedUri;
  int requests = 0;

  @override
  bool get supported => true;

  @override
  Future<String?> treeUri() async => granted ? grantedUri : null;

  @override
  Future<Map<String, Object?>?> request() async {
    requests += 1;
    if (!granted) return null;
    return <String, Object?>{
      'name': 'documents',
      'kind': 'collection',
      'uri': grantedUri,
      'readable': true,
      'writable': true,
    };
  }

  @override
  Future<List<MediaEntry>> list(String collection, String subpath) =>
      inner.list(collection, subpath);

  @override
  Future<String> export(String collection, String name) =>
      inner.export(collection, name);

  @override
  Future<MediaEntry> insert(
    String collection,
    String name,
    String sourcePath, {
    String? mimeType,
  }) =>
      inner.insert(collection, name, sourcePath, mimeType: mimeType);

  @override
  Future<MediaEntry?> stat(String collection, String name) =>
      inner.stat(collection, name);

  @override
  Future<bool> remove(String collection, String name) =>
      inner.remove(collection, name);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory dataDir;
  late Directory mediaDir;
  late FakeSaf saf;
  late MioApi api;

  MioApi build({String platform = 'android', bool withSaf = true}) {
    saf = FakeSaf(files: mediaDir);
    api = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: platform,
      windowActions: const UnsupportedWindowActions(),
      mediaStore: InMemoryMediaStore(files: mediaDir),
      saf: withSaf ? saf : null,
    )..bindBlobUrlFactory((path) => 'http://127.0.0.1:1/blob?ticket=$path');
    return api;
  }

  setUp(() async {
    dataDir = await Directory.systemTemp.createTemp('mio-saf-data');
    mediaDir = await Directory.systemTemp.createTemp('mio-saf-fake');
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

  test('documents is absent until the user grants a folder', () async {
    final files = build();
    final names = asList(await files.call('files.locations', <String, dynamic>{}))
        .map((entry) => entry['name'])
        .toList();
    expect(names, contains('pictures'));
    expect(names, isNot(contains('documents')));
  });

  test('cancelling the picker leaves the location absent', () async {
    final files = build();
    final result = await files.call('files.requestDocuments', <String, dynamic>{});
    expect(result, isNull);
    final names = asList(await files.call('files.locations', <String, dynamic>{}))
        .map((entry) => entry['name'])
        .toList();
    expect(names, isNot(contains('documents')));
  });

  test('a granted folder becomes the documents collection', () async {
    final files = build();
    saf.granted = true;
    saf.grantedUri = 'content://com.android.externalstorage.documents/tree/primary%3ADocs';

    final info = await files.call('files.requestDocuments', <String, dynamic>{})
        as Map<String, Object?>;
    expect(info['name'], 'documents');
    expect(info['kind'], 'collection');
    expect(info['uri'], saf.grantedUri);

    final documents = asList(await files.call('files.locations', <String, dynamic>{}))
        .firstWhere((entry) => entry['name'] == 'documents');
    expect(documents['kind'], 'collection');
    expect(documents['uri'], saf.grantedUri);
  });

  test('text round-trips through the granted folder', () async {
    final files = build();
    saf.granted = true;
    saf.grantedUri = 'content://tree/docs';
    await files.call('files.requestDocuments', <String, dynamic>{});

    await files.call('files.writeText', <String, dynamic>{
      'location': 'documents',
      'path': 'notes/todo.txt',
      'text': 'granted',
    });
    final text = await files.call('files.readText', <String, dynamic>{
      'location': 'documents',
      'path': 'notes/todo.txt',
    });
    expect(text, 'granted');

    final entries = asList(await files.call('files.list', <String, dynamic>{
      'location': 'documents',
    }));
    expect(entries.single['name'], 'notes/todo.txt');
  });

  test('a restored grant brings the location back on the next launch', () async {
    final files = build();
    // Simulates a previous run: the grant exists, nothing asked this time.
    saf.granted = true;
    saf.grantedUri = 'content://tree/docs';

    final names = asList(await files.call('files.locations', <String, dynamic>{}))
        .map((entry) => entry['name'])
        .toList();
    expect(names, contains('documents'));
    expect(saf.requests, 0);
  });

  test('documents is refused without SAF (non-Android)', () async {
    final files = build(platform: 'windows', withSaf: false);
    await expectLater(
      files.call('files.requestDocuments', <String, dynamic>{}),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'UNSUPPORTED')),
    );
  });
}
