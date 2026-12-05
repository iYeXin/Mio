import 'dart:io';

import 'package:flutter/services.dart';

import 'errors.dart';

/// One entry in an Android media collection.
class MediaEntry {
  const MediaEntry({
    required this.name,
    required this.uri,
    required this.size,
    this.mimeType,
    this.modified,
  });

  final String name;
  final String uri;
  final int size;
  final String? mimeType;
  /// Milliseconds since the epoch, as MediaStore reports it.
  final int? modified;

  Map<String, Object?> toJson() => <String, Object?>{
        'name': name,
        'uri': uri,
        'size': size,
        if (mimeType != null) 'mimeType': mimeType,
        if (modified != null) 'modified': modified,
      };

  factory MediaEntry.fromMap(Map<Object?, Object?> map) => MediaEntry(
        name: map['name'] as String? ?? '',
        uri: map['uri'] as String? ?? '',
        size: (map['size'] as num?)?.toInt() ?? 0,
        mimeType: map['mimeType'] as String?,
        modified: (map['modified'] as num?)?.toInt(),
      );
}

/// Android's MediaStore, for the two collections that make sense to apps.
///
/// Writes need no permission on API 29+; reads are limited to the rows this app
/// owns unless the app holds a media read permission, which the platform side
/// enforces through `owner_package_name` filtering.
abstract interface class MediaStoreClient {
  /// Whether collections work on this device (API 29+).
  bool get supported;

  /// Rows the app owns under `<base>/<app>`; [subpath] narrows further.
  Future<List<MediaEntry>> list(String collection, String subpath);

  /// Copies the row's bytes to a cache file and returns its absolute path.
  Future<String> export(String collection, String name);

  /// Inserts `sourcePath` into the collection; returns the new row.
  Future<MediaEntry> insert(
    String collection,
    String name,
    String sourcePath, {
    String? mimeType,
  });

  Future<MediaEntry?> stat(String collection, String name);

  Future<bool> remove(String collection, String name);
}

/// Shared channel call: one error mapping for every collection backend.
Future<Object?> invokeStore(
  MethodChannel channel,
  String method,
  Map<String, Object?> arguments,
) async {
  try {
    return await channel.invokeMethod<Object?>(method, arguments);
  } on PlatformException catch (error) {
    final code = switch (error.code) {
      'UNSUPPORTED' => 'UNSUPPORTED',
      'FS_NOT_FOUND' => 'FS_NOT_FOUND',
      'FS_FORBIDDEN' => 'FS_FORBIDDEN',
      'BAD_REQUEST' => 'BAD_REQUEST',
      _ => 'FS_ERROR',
    };
    throw MioApiException(code, error.message ?? 'Collection call failed', error.details);
  } on MissingPluginException {
    throw const MioApiException(
      'UNSUPPORTED',
      'Collections are not available in this shell',
    );
  }
}

/// Codec-backed implementation; the Kotlin side does the MediaStore work.
class ChannelMediaStore implements MediaStoreClient {
  ChannelMediaStore({
    MethodChannel? channel,
    required this.supported,
    required this.cacheDir,
  }) : _channel = channel ?? const MethodChannel('mio/runtime');

  final MethodChannel _channel;
  final String cacheDir;

  @override
  final bool supported;

  Future<Object?> _call(String method, Map<String, Object?> arguments) =>
      invokeStore(_channel, method, arguments);

  @override
  Future<List<MediaEntry>> list(String collection, String subpath) async {
    final result = await _call('files.mediaStore.list', <String, Object?>{
      'collection': collection,
      'subpath': subpath,
      'cacheDir': cacheDir,
    });
    final rows = (result as List<Object?>? ?? const <Object?>[]);
    return rows
        .whereType<Map<Object?, Object?>>()
        .map(MediaEntry.fromMap)
        .toList(growable: false);
  }

  @override
  Future<String> export(String collection, String name) async {
    final path = await _call('files.mediaStore.export', <String, Object?>{
      'collection': collection,
      'name': name,
      'cacheDir': cacheDir,
    });
    if (path is! String) {
      throw const MioApiException('FS_ERROR', 'MediaStore export returned no path');
    }
    return path;
  }

  @override
  Future<MediaEntry> insert(
    String collection,
    String name,
    String sourcePath, {
    String? mimeType,
  }) async {
    final result = await _call('files.mediaStore.insert', <String, Object?>{
      'collection': collection,
      'name': name,
      'sourcePath': sourcePath,
      'mimeType': mimeType,
    });
    final map = result as Map<Object?, Object?>?;
    if (map == null) {
      throw const MioApiException('FS_ERROR', 'MediaStore insert returned no row');
    }
    return MediaEntry.fromMap(map);
  }

  @override
  Future<MediaEntry?> stat(String collection, String name) async {
    final result = await _call('files.mediaStore.stat', <String, Object?>{
      'collection': collection,
      'name': name,
    });
    final map = result as Map<Object?, Object?>?;
    return map == null ? null : MediaEntry.fromMap(map);
  }

  @override
  Future<bool> remove(String collection, String name) async {
    final result = await _call('files.mediaStore.remove', <String, Object?>{
      'collection': collection,
      'name': name,
    });
    return result == true;
  }
}

/// Test double: a MediaStore that keeps rows in memory.
class InMemoryMediaStore implements MediaStoreClient {
  InMemoryMediaStore({this.supported = true, this.files});

  @override
  final bool supported;

  /// Where `export` writes its temporary copy; required for read tests.
  final Directory? files;

  final Map<String, MediaEntry> _rows = <String, MediaEntry>{};
  final Map<String, Uint8List> _bytes = <String, Uint8List>{};

  String _key(String collection, String name) => '$collection/$name';

  @override
  Future<List<MediaEntry>> list(String collection, String subpath) async {
    return _rows.entries
        .where((entry) => entry.key.startsWith('$collection/'))
        .map((entry) => entry.value)
        .toList();
  }

  @override
  Future<String> export(String collection, String name) async {
    final row = _rows[_key(collection, name)];
    if (row == null) {
      throw MioApiException('FS_NOT_FOUND', 'Not in the collection', {'name': name});
    }
    final directory = files;
    if (directory == null) return row.uri;
    final base = name.split('/').last;
    final target = File('${directory.path}${Platform.pathSeparator}export-$base');
    await target.writeAsBytes(_bytes[_key(collection, name)] ?? Uint8List(0));
    return target.path;
  }

  @override
  Future<MediaEntry> insert(
    String collection,
    String name,
    String sourcePath, {
    String? mimeType,
  }) async {
    final bytes = await File(sourcePath).readAsBytes();
    _bytes[_key(collection, name)] = bytes;
    final row = MediaEntry(
      name: name,
      uri: 'content://media/$collection/$name',
      size: bytes.length,
      mimeType: mimeType,
    );
    _rows[_key(collection, name)] = row;
    return row;
  }

  @override
  Future<MediaEntry?> stat(String collection, String name) async =>
      _rows[_key(collection, name)];

  @override
  Future<bool> remove(String collection, String name) async =>
      _rows.remove(_key(collection, name)) != null;

  void put(String collection, String name, Uint8List bytes) {
    _bytes[_key(collection, name)] = bytes;
  }
}

/// A SAF folder: one directory tree the user granted, kept across restarts.
abstract interface class SafStore implements MediaStoreClient {
  /// The granted tree URI, or null when nothing has been granted yet.
  Future<String?> treeUri();

  /// Opens the system folder picker; null when the user cancels.
  Future<Map<String, Object?>?> request();
}

/// Channel-backed SAF client; the Kotlin side owns the persisted grant.
class ChannelSaf implements SafStore {
  ChannelSaf({MethodChannel? channel, required this.cacheDir})
      : _channel = channel ?? const MethodChannel('mio/runtime');

  final MethodChannel _channel;
  final String cacheDir;

  @override
  bool get supported => true;

  @override
  Future<String?> treeUri() async {
    final value = await invokeStore(_channel, 'files.saf.treeUri', const <String, Object?>{});
    return value is String && value.isNotEmpty ? value : null;
  }

  @override
  Future<Map<String, Object?>?> request() async {
    final value = await invokeStore(_channel, 'files.saf.request', const <String, Object?>{});
    return value is Map ? value.cast<String, Object?>() : null;
  }

  @override
  Future<List<MediaEntry>> list(String collection, String subpath) async {
    final value = await invokeStore(_channel, 'files.saf.list', <String, Object?>{
      'subpath': subpath,
      'cacheDir': cacheDir,
    });
    return (value as List<Object?>? ?? const <Object?>[])
        .whereType<Map<Object?, Object?>>()
        .map(MediaEntry.fromMap)
        .toList(growable: false);
  }

  @override
  Future<String> export(String collection, String name) async {
    final value = await invokeStore(_channel, 'files.saf.export', <String, Object?>{
      'name': name,
      'cacheDir': cacheDir,
    });
    if (value is! String) {
      throw const MioApiException('FS_ERROR', 'SAF export returned no path');
    }
    return value;
  }

  @override
  Future<MediaEntry> insert(
    String collection,
    String name,
    String sourcePath, {
    String? mimeType,
  }) async {
    final value = await invokeStore(_channel, 'files.saf.insert', <String, Object?>{
      'name': name,
      'sourcePath': sourcePath,
      'mimeType': mimeType,
    });
    final map = value as Map<Object?, Object?>?;
    if (map == null) {
      throw const MioApiException('FS_ERROR', 'SAF insert returned no row');
    }
    return MediaEntry.fromMap(map);
  }

  @override
  Future<MediaEntry?> stat(String collection, String name) async {
    final value = await invokeStore(_channel, 'files.saf.stat', <String, Object?>{'name': name});
    final map = value as Map<Object?, Object?>?;
    return map == null ? null : MediaEntry.fromMap(map);
  }

  @override
  Future<bool> remove(String collection, String name) async {
    final value = await invokeStore(_channel, 'files.saf.remove', <String, Object?>{'name': name});
    return value == true;
  }
}