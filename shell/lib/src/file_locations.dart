import 'dart:io';

import 'package:path/path.dart' as p;

import 'errors.dart';
import 'known_folders.dart';
import 'media_store.dart';

/// A place files live, addressed by name instead of by raw path.
///
/// A `directory` location is a real folder on disk (the sandbox, Windows known
/// folders, an attached path). A `collection` is a platform media collection
/// that has no single folder (Android's MediaStore); `uri` carries its base
/// address and `root` is null.
class MioLocation {
  const MioLocation({
    required this.name,
    required this.kind,
    this.root,
    this.uri,
    required this.readable,
    required this.writable,
  });

  final String name;
  final String kind;
  final String? root;
  final String? uri;
  final bool readable;
  final bool writable;

  Map<String, Object?> toJson() => <String, Object?>{
        'name': name,
        'kind': kind,
        'readable': readable,
        'writable': writable,
        if (root != null) 'path': root,
        if (uri != null) 'uri': uri,
      };
}

/// The set of locations this app can use, and the path rules for each.
///
/// The sandbox always exists. On Windows the user's `Downloads`, `Pictures` and
/// `Documents` are added when the shell can resolve them, plus any directory
/// attached at runtime. Android media collections are added when the runtime
/// has a MediaStore client that supports them (API 29+).
class MioLocations {
  MioLocations({
    required String sandboxRoot,
    required String platformName,
    KnownFolders? folders,
    MediaStoreClient? mediaStore,
  })  : _platformName = platformName,
        _folders = folders ??
            (platformName == 'windows'
                ? WindowsKnownFolders()
                : const NoKnownFolders()) {
    _entries.add(MioLocation(
      name: 'sandbox',
      kind: 'directory',
      root: sandboxRoot,
      readable: true,
      writable: true,
    ));
    if (platformName == 'android' && mediaStore != null && mediaStore.supported) {
      const uris = <String, String>{
        'pictures': 'content://media/external/images/media',
        'downloads': 'content://media/external/downloads',
      };
      for (final entry in uris.entries) {
        _entries.add(MioLocation(
          name: entry.key,
          kind: 'collection',
          uri: entry.value,
          readable: true,
          writable: true,
        ));
      }
    }
    if (platformName == 'windows') {
      for (final name in const <String>['downloads', 'pictures', 'documents']) {
        final root = _folders.path(name);
        if (root == null) continue;
        _entries.add(MioLocation(
          name: name,
          kind: 'directory',
          root: root,
          readable: true,
          writable: true,
        ));
      }
    }
  }

  final String _platformName;
  final KnownFolders _folders;
  final List<MioLocation> _entries = <MioLocation>[];
  int _attached = 0;

  List<MioLocation> get all => List<MioLocation>.unmodifiable(_entries);

  MioLocation? byName(String name) {
    for (final entry in _entries) {
      if (entry.name == name) return entry;
    }
    return null;
  }

  /// Adds an absolute directory as a location; desktop only.
  ///
  /// This is the explicit answer to "Windows lets you read any path": the same
  /// call throws `UNSUPPORTED` on Android, where only granted trees are usable.
  MioLocation attach(String absolute) {
    if (_platformName != 'windows') {
      throw MioApiException(
        'UNSUPPORTED',
        'Attaching a path is desktop-only (running on $_platformName)',
      );
    }
    if (!p.isAbsolute(absolute)) {
      throw MioApiException('BAD_REQUEST', 'Attach needs an absolute path', {
        'path': absolute,
      });
    }
    final directory = Directory(absolute);
    if (!directory.existsSync()) {
      throw MioApiException('FS_NOT_FOUND', 'Directory not found', {
        'path': absolute,
      });
    }
    final name = 'attached-${++_attached}';
    final location = MioLocation(
      name: name,
      kind: 'directory',
      root: p.normalize(directory.path),
      readable: true,
      writable: true,
    );
    _entries.add(location);
    return location;
  }

  /// Registers a collection discovered at runtime (SAF).
  MioLocation addCollection(String name, String uri) {
    final existing = byName(name);
    if (existing != null) return existing;
    final location = MioLocation(
      name: name,
      kind: 'collection',
      uri: uri,
      readable: true,
      writable: true,
    );
    _entries.add(location);
    return location;
  }

  /// Absolute path for [relative] inside [location].
  ///
  /// Rejects absolute inputs and anything that normalises outside the location
  /// root, so `..` cannot walk back out of a folder the user picked.
  String pathFor(String location, String relative) {
    final entry = byName(location);
    if (entry == null) {
      throw MioApiException('NOT_FOUND', 'Unknown location: $location');
    }
    final root = entry.root;
    if (root == null) {
      throw MioApiException(
        'UNSUPPORTED',
        'Location $location is a collection; address its entries by name',
      );
    }
    final normalizedRoot = p.normalize(root);
    if (relative.isEmpty || relative == '.') return normalizedRoot;
    if (p.isAbsolute(relative)) {
      throw MioApiException('FS_FORBIDDEN', 'Absolute paths are not allowed', {
        'path': relative,
        'location': location,
      });
    }
    final resolved = p.normalize(p.join(normalizedRoot, relative));
    final prefix =
        normalizedRoot.endsWith(p.separator) ? normalizedRoot : '$normalizedRoot${p.separator}';
    final within = resolved.toLowerCase() == normalizedRoot.toLowerCase() ||
        resolved.toLowerCase().startsWith(prefix.toLowerCase());
    if (!within) {
      throw MioApiException('FS_FORBIDDEN', 'Path escapes the location', {
        'path': relative,
        'location': location,
      });
    }
    return resolved;
  }
}
