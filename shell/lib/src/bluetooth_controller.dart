// ignore_for_file: prefer_initializing_formals
import 'dart:async';
import 'dart:convert';

import 'errors.dart';

typedef MioBleEmit = void Function(String name, Object? data);

/// Adapter boundary for BLE. Production uses `flutter_blue_plus`; tests inject
/// a small deterministic fake without touching native channels.
abstract class MioBleBackend {
  Future<bool> isSupported();
  Future<String> adapterState();
  Stream<String> get adapterStateChanges;
  Stream<List<Map<String, Object?>>> get scanResults;
  Stream<bool> get scanStateChanges;
  bool get isScanning;
  Future<void> startScan({
    required List<String> services,
    required List<String> names,
    required int? timeoutMs,
    required bool continuousUpdates,
  });
  Future<void> stopScan();
  Future<List<Map<String, Object?>>> connectedDevices();
  Stream<Map<String, Object?>> get connectionEvents;
  Stream<Map<String, Object?>> get valueEvents;
  Future<void> connect(
    String id, {
    required bool commercialLicense,
    required int timeoutMs,
    required int mtu,
  });
  Future<void> disconnect(String id, {required int timeoutMs});
  Future<Map<String, Object?>> discover(String id);
  Future<List<int>> read(
    String id,
    String service,
    String characteristic,
    int instanceId,
  );
  Future<void> write(
    String id,
    String service,
    String characteristic,
    int instanceId,
    List<int> value, {
    required bool withoutResponse,
    required bool allowLongWrite,
  });
  Future<void> setNotify(
    String id,
    String service,
    String characteristic,
    int instanceId,
    bool enabled,
  );
  Future<int> requestMtu(String id, int mtu);
  int mtu(String id);
  Future<int> readRssi(String id);
  bool isConnected(String id);
  Future<void> dispose();
}

/// BLE API controller. All operations cross the JSON-RPC control WebSocket;
/// characteristic values are bounded by the BLE MTU and are base64-encoded in
/// params/events. Bulk application data should be chunked above this layer.
class MioBluetoothController {
  MioBluetoothController({required MioBleBackend backend, required MioBleEmit emit})
      : _backend = backend, _emit = emit;

  final MioBleBackend _backend;
  final MioBleEmit _emit;
  final List<StreamSubscription<Object?>> _subscriptions =
      <StreamSubscription<Object?>>[];
  final Map<String, Map<String, Object?>> _scanCache =
      <String, Map<String, Object?>>{};
  final Map<String, String> _scanEncoded = <String, String>{};
  bool _bound = false;
  bool _disposed = false;

  void _ensureBound() {
    if (_bound || _disposed) return;
    _bound = true;
    _subscriptions.add(_backend.adapterStateChanges.listen(
      (state) => _emit('ble.adapterState', <String, Object?>{'state': state}),
      onError: (Object error) => _emit('ble.error', {'message': '$error'}),
    ));
    _subscriptions.add(_backend.scanResults.listen(
      _handleScanResults,
      onError: (Object error) => _emit('ble.error', {'message': '$error'}),
    ));
    _subscriptions.add(_backend.scanStateChanges.listen(
      (scanning) => _emit('ble.scanState', <String, Object?>{'scanning': scanning}),
      onError: (Object error) => _emit('ble.error', {'message': '$error'}),
    ));
    _subscriptions.add(_backend.connectionEvents.listen(
      (event) => _emit('ble.connection', event),
      onError: (Object error) => _emit('ble.error', {'message': '$error'}),
    ));
    _subscriptions.add(_backend.valueEvents.listen(
      (event) => _emit('ble.value', event),
      onError: (Object error) => _emit('ble.error', {'message': '$error'}),
    ));
  }

  void _handleScanResults(List<Map<String, Object?>> results) {
    final seen = <String>{};
    for (final raw in results) {
      final id = raw['id'];
      if (id is! String || id.isEmpty) continue;
      seen.add(id);
      final encoded = jsonEncode(raw);
      if (_scanEncoded[id] == encoded) continue;
      _scanEncoded[id] = encoded;
      final result = Map<String, Object?>.from(raw);
      _scanCache[id] = result;
      _emit('ble.scanResult', result);
    }
    for (final id in _scanEncoded.keys.toList(growable: false)) {
      if (!seen.contains(id)) {
        _scanEncoded.remove(id);
        _scanCache.remove(id);
      }
    }
  }

  Future<Object?> call(String method, Map<String, dynamic> params) async {
    if (_disposed) {
      throw MioApiException('BLE_FAILED', 'The BLE controller is shut down');
    }
    _ensureBound();
    try {
      switch (method) {
        case 'ble.supported':
          return <String, Object?>{'supported': await _backend.isSupported()};
        case 'ble.info':
          final supported = await _backend.isSupported();
          var state = 'unsupported';
          if (supported) {
            state = await _backend.adapterState();
          } else {
            try {
              state = await _backend.adapterState();
            } on Object {
              // Platforms without an adapter may throw instead of reporting
              // unsupported; the explicit supported=false is authoritative.
            }
          }
          return <String, Object?>{
            'supported': supported,
            'state': state,
            'scanning': _backend.isScanning,
          };
        case 'ble.startScan':
          return await _startScan(params);
        case 'ble.stopScan':
          await _backend.stopScan();
          return <String, Object?>{'stopped': true};
        case 'ble.devices':
          return _scanCache.values
              .map((entry) => Map<String, Object?>.from(entry))
              .toList(growable: false);
        case 'ble.connected':
          return await _backend.connectedDevices();
        case 'ble.connect':
          return await _connect(params);
        case 'ble.disconnect':
          return await _disconnect(params);
        case 'ble.discover':
          return await _backend.discover(_id(params));
        case 'ble.read':
          return await _read(params);
        case 'ble.write':
          return await _write(params);
        case 'ble.setNotify':
          return await _setNotify(params);
        case 'ble.requestMtu':
          return await _requestMtu(params);
        case 'ble.readRssi':
          return <String, Object?>{'rssi': await _backend.readRssi(_id(params))};
        default:
          throw MioApiException('METHOD_NOT_FOUND', 'Unknown Mio BLE method: $method');
      }
    } on MioApiException {
      rethrow;
    } on Object catch (error) {
      throw MioApiException('BLE_FAILED', '$error');
    }
  }

  Future<Object?> _startScan(Map<String, dynamic> params) async {
    _ensureBound();
    final services = _stringList(params['services'], 'services');
    final names = _stringList(params['names'], 'names');
    final timeoutMs = _optionalInt(params['timeoutMs'], 'timeoutMs');
    if (timeoutMs != null && (timeoutMs < 1 || timeoutMs > 300000)) {
      throw MioApiException('BAD_REQUEST', 'timeoutMs must be from 1 to 300000');
    }
    _scanCache.clear();
    _scanEncoded.clear();
    await _backend.startScan(
      services: services,
      names: names,
      timeoutMs: timeoutMs,
      continuousUpdates: params['continuousUpdates'] == true,
    );
    return <String, Object?>{'started': true};
  }

  Future<Object?> _connect(Map<String, dynamic> params) async {
    _ensureBound();
    final id = _id(params);
    final license = params['license'];
    if (license != 'nonprofit' && license != 'commercial') {
      throw MioApiException(
        'BAD_REQUEST',
        'ble.connect requires license: "nonprofit" or "commercial" '
            '(flutter_blue_plus license terms)',
      );
    }
    final timeoutMs = _optionalInt(params['timeoutMs'], 'timeoutMs') ?? 20000;
    if (timeoutMs < 1000 || timeoutMs > 120000) {
      throw MioApiException('BAD_REQUEST', 'timeoutMs must be from 1000 to 120000');
    }
    final mtu = _optionalInt(params['mtu'], 'mtu') ?? 512;
    if (mtu < 23 || mtu > 517) {
      throw MioApiException('BAD_REQUEST', 'mtu must be from 23 to 517');
    }
    await _backend.connect(
      id,
      commercialLicense: license == 'commercial',
      timeoutMs: timeoutMs,
      mtu: mtu,
    );
    return <String, Object?>{'id': id, 'connected': _backend.isConnected(id)};
  }

  Future<Object?> _disconnect(Map<String, dynamic> params) async {
    final id = _id(params);
    final timeoutMs = _optionalInt(params['timeoutMs'], 'timeoutMs') ?? 20000;
    if (timeoutMs < 1000 || timeoutMs > 120000) {
      throw MioApiException('BAD_REQUEST', 'timeoutMs must be from 1000 to 120000');
    }
    await _backend.disconnect(id, timeoutMs: timeoutMs);
    return <String, Object?>{'id': id, 'connected': false};
  }

  List<int> _bytesParam(Object? value) {
    if (value is! String) {
      throw MioApiException('BAD_REQUEST', 'data must be a base64 string');
    }
    try {
      final bytes = base64Decode(value);
      if (bytes.length > 512) {
        throw MioApiException('BAD_REQUEST', 'BLE writes are limited to 512 bytes');
      }
      return bytes;
    } on FormatException {
      throw MioApiException('BAD_REQUEST', 'data is not valid base64');
    }
  }

  Future<Object?> _read(Map<String, dynamic> params) async {
    final value = await _backend.read(
      _id(params),
      _required(params['service'], 'service'),
      _required(params['characteristic'], 'characteristic'),
      _instanceId(params),
    );
    return <String, Object?>{'value': base64Encode(value)};
  }

  Future<Object?> _write(Map<String, dynamic> params) async {
    await _backend.write(
      _id(params),
      _required(params['service'], 'service'),
      _required(params['characteristic'], 'characteristic'),
      _instanceId(params),
      _bytesParam(params['data']),
      withoutResponse: params['withoutResponse'] == true,
      allowLongWrite: params['allowLongWrite'] == true,
    );
    return <String, Object?>{'written': true};
  }

  Future<Object?> _setNotify(Map<String, dynamic> params) async {
    final enabled = params['enabled'];
    if (enabled is! bool) {
      throw MioApiException('BAD_REQUEST', 'enabled must be a boolean');
    }
    await _backend.setNotify(
      _id(params),
      _required(params['service'], 'service'),
      _required(params['characteristic'], 'characteristic'),
      _instanceId(params),
      enabled,
    );
    return <String, Object?>{'enabled': enabled};
  }

  Future<Object?> _requestMtu(Map<String, dynamic> params) async {
    final mtu = _optionalInt(params['mtu'], 'mtu');
    if (mtu == null || mtu < 23 || mtu > 517) {
      throw MioApiException('BAD_REQUEST', 'mtu must be from 23 to 517');
    }
    final actual = await _backend.requestMtu(_id(params), mtu);
    return <String, Object?>{'mtu': actual};
  }

  String _id(Map<String, dynamic> params) => _required(params['id'], 'id');

  int _instanceId(Map<String, dynamic> params) {
    final value = _optionalInt(params['instanceId'], 'instanceId') ?? 0;
    if (value < 0) throw MioApiException('BAD_REQUEST', 'instanceId must be non-negative');
    return value;
  }

  static String _required(Object? value, String name) {
    if (value is! String || value.isEmpty) {
      throw MioApiException('BAD_REQUEST', 'Missing string parameter: $name');
    }
    return value;
  }

  static int? _optionalInt(Object? value, String name) {
    if (value == null) return null;
    if (value is int) return value;
    if (value is num && value.toInt() == value) return value.toInt();
    throw MioApiException('BAD_REQUEST', '$name must be an integer');
  }

  static List<String> _stringList(Object? value, String name) {
    if (value == null) return <String>[];
    if (value is! List || value.any((entry) => entry is! String)) {
      throw MioApiException('BAD_REQUEST', '$name must be an array of strings');
    }
    return value.cast<String>().toList(growable: false);
  }

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    for (final subscription in _subscriptions) {
      await subscription.cancel();
    }
    _subscriptions.clear();
    await _backend.dispose();
  }
}
