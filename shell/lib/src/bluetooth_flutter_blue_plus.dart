import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_blue_plus/flutter_blue_plus.dart';

import 'bluetooth_controller.dart';
import 'errors.dart';

/// Production BLE backend built on flutter_blue_plus 2.x.
class FlutterBluePlusBackend implements MioBleBackend {
  final StreamController<Map<String, Object?>> _connectionEvents =
      StreamController<Map<String, Object?>>.broadcast();
  final StreamController<Map<String, Object?>> _valueEvents =
      StreamController<Map<String, Object?>>.broadcast();
  final Map<String, StreamSubscription<BluetoothConnectionState>> _connectionSubs =
      <String, StreamSubscription<BluetoothConnectionState>>{};
  final Map<String, StreamSubscription<List<int>>> _notificationSubs =
      <String, StreamSubscription<List<int>>>{};

  @override
  Future<bool> isSupported() => _run(() => FlutterBluePlus.isSupported);

  @override
  Future<String> adapterState() =>
      _run(() async => _adapterName(await FlutterBluePlus.adapterState.first));

  @override
  Stream<String> get adapterStateChanges =>
      FlutterBluePlus.adapterState.map(_adapterName);

  @override
  Stream<List<Map<String, Object?>>> get scanResults =>
      FlutterBluePlus.scanResults.map(
        (results) => results.map(_scanResultMap).toList(growable: false),
      );

  @override
  Stream<bool> get scanStateChanges => FlutterBluePlus.isScanning;

  @override
  bool get isScanning => FlutterBluePlus.isScanningNow;

  @override
  Future<void> startScan({
    required List<String> services,
    required List<String> names,
    required int? timeoutMs,
    required bool continuousUpdates,
  }) {
    return _run(() => FlutterBluePlus.startScan(
          withServices: services.map(Guid.new).toList(growable: false),
          withNames: names,
          timeout: timeoutMs == null ? null : Duration(milliseconds: timeoutMs),
          continuousUpdates: continuousUpdates,
        ));
  }

  @override
  Future<void> stopScan() => _run(FlutterBluePlus.stopScan);

  @override
  Future<List<Map<String, Object?>>> connectedDevices() => _run(
        () async => FlutterBluePlus.connectedDevices
            .map(_deviceMap)
            .toList(growable: false),
      );

  @override
  Stream<Map<String, Object?>> get connectionEvents => _connectionEvents.stream;

  @override
  Stream<Map<String, Object?>> get valueEvents => _valueEvents.stream;

  @override
  Future<void> connect(
    String id, {
    required bool commercialLicense,
    required int timeoutMs,
    required int mtu,
  }) {
    return _run(() async {
      await _device(id).connect(
        license: commercialLicense ? License.commercial : License.nonprofit,
        timeout: Duration(milliseconds: timeoutMs),
        mtu: mtu,
      );
      _watchConnection(id);
    });
  }

  @override
  Future<void> disconnect(String id, {required int timeoutMs}) {
    return _run(
      () => _device(id).disconnect(timeout: (timeoutMs / 1000).ceil()),
    );
  }

  @override
  Future<Map<String, Object?>> discover(String id) {
    return _run(() async {
      final services = await _device(id).discoverServices(timeout: 15);
      return <String, Object?>{
        'id': id,
        'services': services
            .map((service) => <String, Object?>{
                  'uuid': service.serviceUuid.str,
                  'primary': service.isPrimary,
                  'characteristics': service.characteristics
                      .map((characteristic) => <String, Object?>{
                            'uuid': characteristic.characteristicUuid.str,
                            'instanceId': characteristic.instanceId,
                            'properties': <String, Object?>{
                              'read': characteristic.properties.read,
                              'write': characteristic.properties.write,
                              'writeWithoutResponse':
                                  characteristic.properties.writeWithoutResponse,
                              'notify': characteristic.properties.notify,
                              'indicate': characteristic.properties.indicate,
                            },
                            'descriptors': characteristic.descriptors
                                .map((descriptor) => <String, Object?>{
                                      'uuid': descriptor.descriptorUuid.str,
                                    })
                                .toList(growable: false),
                          })
                      .toList(growable: false),
                })
            .toList(growable: false),
      };
    });
  }

  @override
  Future<List<int>> read(
    String id,
    String service,
    String characteristic,
    int instanceId,
  ) {
    return _run(() async {
      final target = await _characteristic(id, service, characteristic, instanceId);
      return await target.read(timeout: 15);
    });
  }

  @override
  Future<void> write(
    String id,
    String service,
    String characteristic,
    int instanceId,
    List<int> value, {
    required bool withoutResponse,
    required bool allowLongWrite,
  }) {
    return _run(() async {
      final target = await _characteristic(id, service, characteristic, instanceId);
      await target.write(
        value,
        withoutResponse: withoutResponse,
        allowLongWrite: allowLongWrite,
        timeout: 15,
      );
    });
  }

  @override
  Future<void> setNotify(
    String id,
    String service,
    String characteristic,
    int instanceId,
    bool enabled,
  ) {
    return _run(() async {
      final target = await _characteristic(id, service, characteristic, instanceId);
      final key = '$id|${target.serviceUuid.str}|'
          '${target.characteristicUuid.str}|${target.instanceId}';
      if (!enabled) {
        await target.setNotifyValue(false, timeout: 15);
        await _notificationSubs.remove(key)?.cancel();
        return;
      }
      final ok = await target.setNotifyValue(true, timeout: 15);
      if (!ok) {
        throw MioApiException(
          'BLE_FAILED',
          'The peripheral did not accept notifications for ${target.characteristicUuid.str}',
        );
      }
      await _notificationSubs[key]?.cancel();
      _notificationSubs[key] = target.onValueReceived.listen(
        (value) => _valueEvents.add(<String, Object?>{
          'id': id,
          'service': target.serviceUuid.str,
          'characteristic': target.characteristicUuid.str,
          'instanceId': target.instanceId,
          'value': base64Encode(value),
        }),
        onError: (Object error) => _valueEvents.add(<String, Object?>{
          'id': id,
          'error': '$error',
        }),
      );
    });
  }

  @override
  Future<int> requestMtu(String id, int mtu) =>
      _run(() => _device(id).requestMtu(mtu, timeout: 15));

  @override
  int mtu(String id) => _device(id).mtuNow;

  @override
  Future<int> readRssi(String id) => _run(() => _device(id).readRssi(timeout: 15));

  @override
  bool isConnected(String id) => _device(id).isConnected;

  @override
  Future<void> dispose() async {
    for (final subscription in _notificationSubs.values) {
      await subscription.cancel();
    }
    _notificationSubs.clear();
    for (final subscription in _connectionSubs.values) {
      await subscription.cancel();
    }
    _connectionSubs.clear();
    await _connectionEvents.close();
    await _valueEvents.close();
  }

  BluetoothDevice _device(String id) => BluetoothDevice.fromId(id);

  void _watchConnection(String id) {
    if (_connectionSubs.containsKey(id)) return;
    final device = _device(id);
    _connectionSubs[id] = device.connectionState.listen(
      (state) {
        final disconnected = state == BluetoothConnectionState.disconnected;
        _connectionEvents.add(<String, Object?>{
          'id': id,
          'state': disconnected ? 'disconnected' : 'connected',
        });
        if (disconnected) unawaited(_clearNotifications(id));
      },
      onError: (Object error) => _connectionEvents.add(<String, Object?>{
        'id': id,
        'error': '$error',
      }),
    );
  }

  Future<void> _clearNotifications(String id) async {
    final prefix = '$id|';
    final keys = _notificationSubs.keys
        .where((key) => key.startsWith(prefix))
        .toList(growable: false);
    for (final key in keys) {
      await _notificationSubs.remove(key)?.cancel();
    }
  }

  Future<BluetoothCharacteristic> _characteristic(
    String id,
    String serviceUuid,
    String characteristicUuid,
    int instanceId,
  ) async {
    final device = _device(id);
    var services = device.servicesList;
    if (services.isEmpty) services = await device.discoverServices(timeout: 15);
    final wantedService = Guid(serviceUuid);
    final wantedCharacteristic = Guid(characteristicUuid);
    for (final service in services) {
      if (service.serviceUuid != wantedService) continue;
      for (final characteristic in service.characteristics) {
        if (characteristic.characteristicUuid == wantedCharacteristic &&
            characteristic.instanceId == instanceId) {
          return characteristic;
        }
      }
    }
    throw MioApiException(
      'BLE_CHARACTERISTIC_NOT_FOUND',
      'No characteristic $characteristicUuid in service $serviceUuid '
          '(instance $instanceId)',
    );
  }

  Future<T> _run<T>(Future<T> Function() action) async {
    try {
      return await action();
    } on MioApiException {
      rethrow;
    } on FlutterBluePlusException catch (error) {
      throw MioApiException(
        'BLE_FAILED',
        '${error.function}: ${error.description ?? error.code}',
        <String, Object?>{
          'platform': error.platform.name,
          'code': error.code,
        },
      );
    } on PlatformException catch (error) {
      throw MioApiException(
        'BLE_FAILED',
        error.message ?? error.code,
        <String, Object?>{'code': error.code},
      );
    } on ArgumentError catch (error) {
      throw MioApiException('BAD_REQUEST', '${error.message}');
    } on Object catch (error) {
      throw MioApiException('BLE_FAILED', '$error');
    }
  }

  static String _adapterName(BluetoothAdapterState state) {
    return switch (state) {
      BluetoothAdapterState.on => 'turnedOn',
      BluetoothAdapterState.off => 'turnedOff',
      BluetoothAdapterState.unavailable => 'unsupported',
      BluetoothAdapterState.unauthorized => 'unauthorized',
      BluetoothAdapterState.turningOn => 'turningOn',
      BluetoothAdapterState.turningOff => 'turningOff',
      BluetoothAdapterState.unknown => 'unknown',
    };
  }

  static Map<String, Object?> _deviceMap(BluetoothDevice device) {
    return <String, Object?>{
      'id': device.remoteId.str,
      'name': device.platformName.isNotEmpty ? device.platformName : device.advName,
    };
  }

  static Map<String, Object?> _scanResultMap(ScanResult result) {
    final adv = result.advertisementData;
    return <String, Object?>{
      'id': result.device.remoteId.str,
      'name': adv.advName.isNotEmpty ? adv.advName : result.device.platformName,
      'rssi': result.rssi,
      'connectable': adv.connectable,
      'services': adv.serviceUuids.map((guid) => guid.str).toList(growable: false),
      'manufacturerData': adv.manufacturerData.entries
          .map((entry) => <String, Object?>{
                'companyId': entry.key,
                'data': base64Encode(entry.value),
              })
          .toList(growable: false),
      'serviceData': adv.serviceData.entries
          .map((entry) => <String, Object?>{
                'service': entry.key.str,
                'data': base64Encode(entry.value),
              })
          .toList(growable: false),
      'txPower': adv.txPowerLevel,
      'timeStamp': result.timeStamp.toIso8601String(),
    };
  }
}
