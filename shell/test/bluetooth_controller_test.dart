import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/bluetooth_controller.dart';
import 'package:mio_shell/src/errors.dart';

class FakeBleBackend implements MioBleBackend {
  final StreamController<String> adapterStates = StreamController<String>.broadcast();
  final StreamController<List<Map<String, Object?>>> scans =
      StreamController<List<Map<String, Object?>>>.broadcast();
  final StreamController<bool> scanningStates = StreamController<bool>.broadcast();
  final StreamController<Map<String, Object?>> connections =
      StreamController<Map<String, Object?>>.broadcast();
  final StreamController<Map<String, Object?>> values =
      StreamController<Map<String, Object?>>.broadcast();

  bool supported = true;
  String state = 'turnedOn';
  bool scanning = false;
  bool connected = false;
  int mtuNow = 23;
  bool disposed = false;
  Object? nextError;
  final List<String> calls = <String>[];
  Map<String, Object?> connectArgs = <String, Object?>{};
  Map<String, Object?> scanArgs = <String, Object?>{};
  List<int> lastWritten = <int>[];
  Map<String, Object?>? lastWriteArgs;
  List<int> readValue = <int>[1, 2, 3, 255];
  final Set<String> notified = <String>{};

  void _maybeThrow() {
    final error = nextError;
    if (error != null) {
      nextError = null;
      throw error;
    }
  }

  @override
  Future<bool> isSupported() async {
    calls.add('supported');
    _maybeThrow();
    return supported;
  }

  @override
  Future<String> adapterState() async => state;

  @override
  Stream<String> get adapterStateChanges => adapterStates.stream;

  @override
  Stream<List<Map<String, Object?>>> get scanResults => scans.stream;

  @override
  Stream<bool> get scanStateChanges => scanningStates.stream;

  @override
  bool get isScanning => scanning;

  @override
  Future<void> startScan({
    required List<String> services,
    required List<String> names,
    required int? timeoutMs,
    required bool continuousUpdates,
  }) async {
    calls.add('startScan');
    _maybeThrow();
    scanArgs = <String, Object?>{
      'services': services,
      'names': names,
      'timeoutMs': timeoutMs,
      'continuousUpdates': continuousUpdates,
    };
    scanning = true;
    scanningStates.add(true);
  }

  @override
  Future<void> stopScan() async {
    calls.add('stopScan');
    _maybeThrow();
    scanning = false;
    scanningStates.add(false);
  }

  @override
  Future<List<Map<String, Object?>>> connectedDevices() async =>
      connected ? <Map<String, Object?>>[<String, Object?>{'id': 'AA', 'name': 'Fake'}] : [];

  @override
  Stream<Map<String, Object?>> get connectionEvents => connections.stream;

  @override
  Stream<Map<String, Object?>> get valueEvents => values.stream;

  @override
  Future<void> connect(
    String id, {
    required bool commercialLicense,
    required int timeoutMs,
    required int mtu,
  }) async {
    calls.add('connect');
    _maybeThrow();
    connectArgs = <String, Object?>{
      'id': id,
      'commercialLicense': commercialLicense,
      'timeoutMs': timeoutMs,
      'mtu': mtu,
    };
    connected = true;
    connections.add(<String, Object?>{'id': id, 'state': 'connected'});
  }

  @override
  Future<void> disconnect(String id, {required int timeoutMs}) async {
    calls.add('disconnect');
    _maybeThrow();
    connected = false;
    connections.add(<String, Object?>{'id': id, 'state': 'disconnected'});
  }

  @override
  Future<Map<String, Object?>> discover(String id) async => <String, Object?>{
        'id': id,
        'services': <Object?>[
          <String, Object?>{
            'uuid': 'service',
            'primary': true,
            'characteristics': <Object?>[
              <String, Object?>{'uuid': 'char', 'instanceId': 0},
            ],
          },
        ],
      };

  @override
  Future<List<int>> read(
    String id,
    String service,
    String characteristic,
    int instanceId,
  ) async {
    calls.add('read');
    _maybeThrow();
    return readValue;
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
  }) async {
    calls.add('write');
    _maybeThrow();
    lastWritten = value;
    lastWriteArgs = <String, Object?>{
      'id': id,
      'service': service,
      'characteristic': characteristic,
      'instanceId': instanceId,
      'withoutResponse': withoutResponse,
      'allowLongWrite': allowLongWrite,
    };
  }

  @override
  Future<void> setNotify(
    String id,
    String service,
    String characteristic,
    int instanceId,
    bool enabled,
  ) async {
    calls.add('setNotify');
    _maybeThrow();
    if (enabled) {
      notified.add('$id|$service|$characteristic|$instanceId');
    } else {
      notified.remove('$id|$service|$characteristic|$instanceId');
    }
  }

  @override
  Future<int> requestMtu(String id, int mtu) async {
    calls.add('requestMtu');
    _maybeThrow();
    mtuNow = mtu;
    return mtu;
  }

  @override
  int mtu(String id) => mtuNow;

  @override
  Future<int> readRssi(String id) async => -42;

  @override
  bool isConnected(String id) => connected;

  @override
  Future<void> dispose() async {
    disposed = true;
    await adapterStates.close();
    await scans.close();
    await scanningStates.close();
    await connections.close();
    await values.close();
  }
}

void main() {
  late FakeBleBackend backend;
  late MioBluetoothController controller;
  late List<MapEntry<String, Object?>> events;

  setUp(() {
    backend = FakeBleBackend();
    events = <MapEntry<String, Object?>>[];
    controller = MioBluetoothController(
      backend: backend,
      emit: (name, data) => events.add(MapEntry(name, data)),
    );
  });

  tearDown(() async {
    await controller.dispose();
  });

  test('supported and info route to the adapter', () async {
    expect(await controller.call('ble.supported', <String, dynamic>{}),
        <String, Object?>{'supported': true});
    expect(await controller.call('ble.info', <String, dynamic>{}), <String, Object?>{
      'supported': true,
      'state': 'turnedOn',
      'scanning': false,
    });
    backend.supported = false;
    expect(await controller.call('ble.supported', <String, dynamic>{}),
        <String, Object?>{'supported': false});
  });

  test('scan forwards filters, emits deduplicated results and buffers devices', () async {
    await controller.call('ble.startScan', <String, dynamic>{
      'services': <String>['180d'],
      'names': <String>['Pulse'],
      'timeoutMs': 5000,
      'continuousUpdates': true,
    });
    expect(backend.scanArgs, <String, Object?>{
      'services': <String>['180d'],
      'names': <String>['Pulse'],
      'timeoutMs': 5000,
      'continuousUpdates': true,
    });

    final first = <String, Object?>{
      'id': 'AA',
      'name': 'Pulse',
      'rssi': -60,
      'connectable': true,
      'services': <String>['180d'],
      'manufacturerData': <Object?>[],
      'serviceData': <Object?>[],
      'txPower': null,
      'timeStamp': 't1',
    };
    backend.scans.add(<Map<String, Object?>>[first]);
    await Future<void>.delayed(Duration.zero);
    backend.scans.add(<Map<String, Object?>>[
      <String, Object?>{...first},
      <String, Object?>{...first, 'id': 'BB', 'name': 'Other', 'rssi': -70},
    ]);
    await Future<void>.delayed(Duration.zero);
    backend.scans.add(<Map<String, Object?>>[
      <String, Object?>{...first, 'rssi': -55, 'timeStamp': 't2'},
      <String, Object?>{...first, 'id': 'BB', 'name': 'Other', 'rssi': -70},
    ]);
    await Future<void>.delayed(Duration.zero);
    final scanEvents = events.where((entry) => entry.key == 'ble.scanResult').toList();
    expect(scanEvents.map((entry) => (entry.value as Map)['id']), <Object?>['AA', 'BB', 'AA']);
    expect((scanEvents.last.value as Map)['rssi'], -55);

    final devices = await controller.call('ble.devices', <String, dynamic>{} ) as List;
    expect(devices.length, 2);
    expect(backend.calls, contains('startScan'));

    await controller.call('ble.stopScan', <String, dynamic>{});
    expect(backend.scanning, isFalse);
    expect(events.any((entry) => entry.key == 'ble.scanState' &&
        (entry.value as Map)['scanning'] == false), isTrue);
  });

  test('connect requires an explicit license and forwards timeout/MTU', () async {
    await expectLater(
      controller.call('ble.connect', <String, dynamic>{'id': 'AA'}),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'BAD_REQUEST')
            .having((error) => error.message, 'message', contains('license')),
      ),
    );
    expect(backend.calls, isEmpty);

    final result = await controller.call('ble.connect', <String, dynamic>{
      'id': 'AA',
      'license': 'commercial',
      'timeoutMs': 5000,
      'mtu': 247,
    }) as Map<String, Object?>;
    expect(result, <String, Object?>{'id': 'AA', 'connected': true});
    expect(backend.connectArgs, <String, Object?>{
      'id': 'AA',
      'commercialLicense': true,
      'timeoutMs': 5000,
      'mtu': 247,
    });
    expect(events.last.key, 'ble.connection');
    expect((events.last.value as Map)['state'], 'connected');

    final connected = await controller.call('ble.connected', <String, dynamic>{}) as List;
    expect(connected.single, <String, Object?>{'id': 'AA', 'name': 'Fake'});

    await controller.call('ble.disconnect', <String, dynamic>{'id': 'AA'});
    expect((events.last.value as Map)['state'], 'disconnected');
  });

  test('read/write use base64 and validate buffers and flags', () async {
    final read = await controller.call('ble.read', <String, dynamic>{
      'id': 'AA',
      'service': 'svc',
      'characteristic': 'chr',
    }) as Map<String, Object?>;
    expect(read['value'], base64Encode(<int>[1, 2, 3, 255]));
    expect(backend.calls.last, 'read');

    await controller.call('ble.write', <String, dynamic>{
      'id': 'AA',
      'service': 'svc',
      'characteristic': 'chr',
      'instanceId': 2,
      'data': base64Encode(<int>[9, 8, 7]),
      'withoutResponse': true,
      'allowLongWrite': true,
    });
    expect(backend.lastWritten, <int>[9, 8, 7]);
    expect(backend.lastWriteArgs, <String, Object?>{
      'id': 'AA',
      'service': 'svc',
      'characteristic': 'chr',
      'instanceId': 2,
      'withoutResponse': true,
      'allowLongWrite': true,
    });

    await expectLater(
      controller.call('ble.write', <String, dynamic>{
        'id': 'AA',
        'service': 'svc',
        'characteristic': 'chr',
        'data': 'not base64!!',
      }),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'BAD_REQUEST'),
      ),
    );
    await expectLater(
      controller.call('ble.write', <String, dynamic>{
        'id': 'AA',
        'service': 'svc',
        'characteristic': 'chr',
        'data': base64Encode(List<int>.filled(513, 1)),
      }),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'BAD_REQUEST')
            .having((error) => error.message, 'message', contains('512')),
      ),
    );
  });

  test('discover, notify, MTU and RSSI are exposed', () async {
    final discovered = await controller.call('ble.discover', <String, dynamic>{'id': 'AA'})
        as Map<String, Object?>;
    expect(discovered['id'], 'AA');

    await controller.call('ble.setNotify', <String, dynamic>{
      'id': 'AA',
      'service': 'svc',
      'characteristic': 'chr',
      'enabled': true,
    });
    expect(backend.notified, contains('AA|svc|chr|0'));
    backend.values.add(<String, Object?>{
      'id': 'AA',
      'service': 'svc',
      'characteristic': 'chr',
      'instanceId': 0,
      'value': base64Encode(<int>[4, 5]),
    });
    await Future<void>.delayed(Duration.zero);
    expect(events.last.key, 'ble.value');
    expect((events.last.value as Map)['value'], base64Encode(<int>[4, 5]));

    final mtu = await controller.call('ble.requestMtu', <String, dynamic>{
      'id': 'AA',
      'mtu': 247,
    }) as Map<String, Object?>;
    expect(mtu['mtu'], 247);
    expect((await controller.call('ble.readRssi', <String, dynamic>{'id': 'AA'}) as Map)['rssi'], -42);
  });

  test('backend failures become BLE_FAILED and dispose closes the backend', () async {
    backend.nextError = MioApiException('BLE_FAILED', 'radio is off');
    await expectLater(
      controller.call('ble.startScan', <String, dynamic>{}),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'BLE_FAILED')
            .having((error) => error.message, 'message', 'radio is off'),
      ),
    );
    backend.nextError = StateError('unexpected');
    await expectLater(
      controller.call('ble.supported', <String, dynamic>{}),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'BLE_FAILED')
            .having((error) => error.message, 'message', contains('unexpected')),
      ),
    );
    await controller.dispose();
    expect(backend.disposed, isTrue);
    await expectLater(
      controller.call('ble.supported', <String, dynamic>{}),
      throwsA(isA<MioApiException>()),
    );
  });
}
