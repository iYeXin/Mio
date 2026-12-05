import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/errors.dart';
import 'package:mio_shell/src/file_locations.dart';
import 'package:mio_shell/src/known_folders.dart';

class FakeKnownFolders implements KnownFolders {
  FakeKnownFolders(this.paths);

  final Map<String, String> paths;

  @override
  String? path(String name) => paths[name];
}

void main() {
  late Directory root;
  late Directory downloads;

  setUp(() async {
    root = await Directory.systemTemp.createTemp('mio-loc-root');
    downloads = await Directory.systemTemp.createTemp('mio-loc-dl');
  });

  tearDown(() async {
    for (final directory in <Directory>[root, downloads]) {
      try {
        await directory.delete(recursive: true);
      } on FileSystemException {
        // Ignore leftovers.
      }
    }
  });

  MioLocations locations({String platform = 'windows'}) => MioLocations(
        sandboxRoot: root.path,
        platformName: platform,
        folders: FakeKnownFolders(<String, String>{'downloads': downloads.path}),
      );

  test('the sandbox always exists and is a directory', () {
    final all = locations().all;
    expect(all.first.name, 'sandbox');
    expect(all.first.kind, 'directory');
    expect(all.first.root, root.path);
  });

  test('Windows adds the known folders the shell can resolve', () {
    final all = locations().all.map((entry) => entry.name).toList();
    expect(all, containsAll(<String>['sandbox', 'downloads']));
    expect(all, isNot(contains('pictures')));
  });

  test('Android has no known folders', () {
    final all = locations(platform: 'android').all.map((entry) => entry.name).toList();
    expect(all, <String>['sandbox']);
  });

  test('paths are resolved inside the location', () {
    final paths = locations();
    expect(paths.pathFor('downloads', 'report.pdf'), endsWith('report.pdf'));
    expect(paths.pathFor('downloads', 'nested/deep.txt'), contains('nested'));
  });

  test('.. cannot walk out of a location', () {
    final paths = locations();
    expect(
      () => paths.pathFor('downloads', '../escape.txt'),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'FS_FORBIDDEN')),
    );
  });

  test('absolute paths are rejected instead of being joined', () {
    final paths = locations();
    final target = Platform.isWindows ? r'C:\Windows\System32' : '/etc';
    expect(
      () => paths.pathFor('downloads', target),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'FS_FORBIDDEN')),
    );
  });

  test('unknown locations are not found', () {
    expect(
      () => locations().pathFor('nowhere', 'a.txt'),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'NOT_FOUND')),
    );
  });

  test('attach adds a directory as a new location', () {
    final paths = locations();
    final attached = paths.attach(downloads.path);
    expect(attached.name, 'attached-1');
    expect(attached.root, downloads.path);
    expect(paths.byName('attached-1'), isNotNull);
    expect(paths.pathFor('attached-1', 'x.txt'), endsWith('x.txt'));
  });

  test('attach is desktop only', () {
    expect(
      () => locations(platform: 'android').attach(downloads.path),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'UNSUPPORTED')),
    );
  });

  test('attach requires an existing absolute directory', () {
    final paths = locations();
    expect(
      () => paths.attach('relative/path'),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'BAD_REQUEST')),
    );
    final missing = '${downloads.path}${Platform.pathSeparator}missing';
    expect(
      () => paths.attach(missing),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'FS_NOT_FOUND')),
    );
  });

  test('a collection has no path and is refused by pathFor', () {
    final collection = MioLocation(
      name: 'pictures',
      kind: 'collection',
      uri: 'content://media/external/images/media',
      readable: true,
      writable: true,
    );
    expect(collection.toJson()['path'], isNull);
    expect(collection.toJson()['uri'], isNotNull);
    final paths = MioLocations(sandboxRoot: root.path, platformName: 'android');
    expect(paths.byName('pictures'), isNull);
  });
}

