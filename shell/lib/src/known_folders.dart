import 'dart:ffi';
import 'dart:io';

import 'package:ffi/ffi.dart';

/// Absolute locations of the folders a desktop app shares with the user.
///
/// `Documents`, `Pictures` and `Downloads` are *known folders*: the shell can
/// redirect them (OneDrive does this by default for Documents), so joining
/// `%USERPROFILE%` and a name is wrong on a large share of machines. Ask
/// Windows instead.
abstract interface class KnownFolders {
  /// Absolute path for [name] (`downloads`, `pictures`, `documents`), or null
  /// when the platform has no such folder.
  String? path(String name);
}

/// Used on every non-Windows platform: there are no known folders to resolve.
class NoKnownFolders implements KnownFolders {
  const NoKnownFolders();

  @override
  String? path(String name) => null;
}

/// Windows implementation backed by `SHGetKnownFolderPath`.
class WindowsKnownFolders implements KnownFolders {
  WindowsKnownFolders({Map<String, String>? fallback}) : _fallback = fallback ?? const {};

  /// `%USERPROFILE%`-based guesses, used only when the shell call fails. They
  /// are wrong for redirected folders, which is why they are a fallback.
  final Map<String, String> _fallback;

  @override
  String? path(String name) {
    final id = _ids[name];
    if (id != null) {
      final resolved = _call(id);
      if (resolved != null) return resolved;
    }
    final guess = _fallback[name] ?? _userProfileGuess(name);
    if (guess == null) return null;
    return Directory(guess).existsSync() ? guess : null;
  }

  String? _userProfileGuess(String name) {
    final home = Platform.environment['USERPROFILE'];
    if (home == null || home.isEmpty) return null;
    const folders = <String, String>{
      'downloads': 'Downloads',
      'pictures': 'Pictures',
      'documents': 'Documents',
    };
    final folder = folders[name];
    return folder == null ? null : '$home\\$folder';
  }

  String? _call(List<int> guid) {
    final id = calloc<Uint8>(16);
    final out = calloc<Pointer<Utf16>>();
    try {
      for (var i = 0; i < 16; i++) {
        id[i] = guid[i];
      }
      final hr = _shGetKnownFolderPath(id.cast(), 0, 0, out);
      if (hr != 0) return null;
      final pointer = out.value;
      if (pointer == nullptr) return null;
      try {
        return pointer.toDartString();
      } finally {
        _coTaskMemFree(pointer.cast());
      }
    } on Object {
      // A host without the DLLs (or a stripped environment) falls back.
      return null;
    } finally {
      calloc.free(id);
      calloc.free(out);
    }
  }

  /// `FOLDERID_Downloads`, `FOLDERID_Pictures`, `FOLDERID_Documents` as the
  /// little-endian bytes of their GUIDs.
  static const Map<String, List<int>> _ids = <String, List<int>>{
    'downloads': <int>[0x90, 0xE2, 0x4D, 0x37, 0x3F, 0x12, 0x65, 0x45, 0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B],
    'pictures': <int>[0x30, 0x81, 0xE2, 0x33, 0x1E, 0x4E, 0x76, 0x46, 0x83, 0x5A, 0x98, 0x39, 0x5C, 0x3B, 0xC3, 0xBB],
    'documents': <int>[0xD0, 0x9A, 0xD3, 0xFD, 0x8F, 0x23, 0xAF, 0x46, 0xAD, 0xB4, 0x6C, 0x85, 0x48, 0x03, 0x69, 0xC7],
  };

  static final DynamicLibrary _shell32 = DynamicLibrary.open('shell32.dll');
  static final DynamicLibrary _ole32 = DynamicLibrary.open('ole32.dll');

  static final int Function(Pointer<Uint8>, int, int, Pointer<Pointer<Utf16>>)
      _shGetKnownFolderPath = _shell32.lookupFunction<
          Int32 Function(Pointer<Uint8>, Uint32, IntPtr, Pointer<Pointer<Utf16>>),
          int Function(Pointer<Uint8>, int, int, Pointer<Pointer<Utf16>>)>(
    'SHGetKnownFolderPath',
  );

  static final void Function(Pointer<Utf16>) _coTaskMemFree = _ole32.lookupFunction<
      Void Function(Pointer<Utf16>),
      void Function(Pointer<Utf16>)>('CoTaskMemFree');
}
