const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const protobuf = require('protobufjs');
const sqlite3 = require('sqlite3').verbose();
const { computeHopAnalysis } = require('../../src/utils/hop-analysis');

function loadMeshtasticRoot() {
    return new Promise((resolve, reject) => {
        const root = new protobuf.Root();
        root.resolvePath = (origin, target) => path.join(__dirname, '../../protobufs', target);
        root.load([
            'meshtastic/mqtt.proto',
            'meshtastic/telemetry.proto',
            'meshtastic/portnums.proto',
            'meshtastic/mesh.proto',
            'meshtastic/channel.proto',
            'meshtastic/config.proto'
        ], { keepCase: true }, (err) => {
            if (err) reject(err);
            else resolve(root);
        });
    });
}

test('Data Accuracy 1: Meshtastic Protobuf decoding preserves exact text, GPS coordinates, telemetry, nodeinfo, and traceroute', async () => {
    const root = await loadMeshtasticRoot();
    const ServiceEnvelope = root.lookupType('meshtastic.ServiceEnvelope');
    const Data = root.lookupType('meshtastic.Data');
    const Position = root.lookupType('meshtastic.Position');
    const Telemetry = root.lookupType('meshtastic.Telemetry');
    const User = root.lookupType('meshtastic.User');
    const RouteDiscovery = root.lookupType('meshtastic.RouteDiscovery');

    // 1. TEXT_MESSAGE_APP (UTF-8)
    const textBytes = Buffer.from('測試中文訊息 📡 OK', 'utf8');
    const textDataBytes = Data.encode(Data.create({ portnum: 1, payload: textBytes })).finish();
    const textEnvBytes = ServiceEnvelope.encode(ServiceEnvelope.create({
        channel_id: 'MediumFast',
        gateway_id: '!aabbccdd',
        packet: {
            from: 0x11223344,
            to: 0xffffffff,
            id: 99001,
            rx_snr: 6.5,
            rx_rssi: -82,
            hop_limit: 2,
            hop_start: 3,
            decoded: Data.decode(textDataBytes)
        }
    })).finish();
    const decodedTextEnv = ServiceEnvelope.decode(textEnvBytes);
    assert.equal(decodedTextEnv.packet.decoded.portnum, 1);
    assert.equal(Buffer.from(decodedTextEnv.packet.decoded.payload).toString('utf8'), '測試中文訊息 📡 OK');
    assert.equal(decodedTextEnv.packet.hop_start - decodedTextEnv.packet.hop_limit, 1);

    // 2. POSITION_APP (Taipei 101: 25.033964, 121.564468, alt 105m)
    const posBytes = Position.encode(Position.create({
        latitude_i: 250339640,
        longitude_i: 1215644680,
        altitude: 105,
        sats_in_view: 11
    })).finish();
    const posObj = Position.toObject(Position.decode(posBytes), { enums: String, defaults: true });
    assert.equal(posObj.latitude_i / 1e7, 25.033964);
    assert.equal(posObj.longitude_i / 1e7, 121.564468);
    assert.equal(posObj.altitude, 105);

    // 3. TELEMETRY_APP (device_metrics & environment_metrics)
    const telBytes = Telemetry.encode(Telemetry.create({
        time: 1700000000,
        device_metrics: {
            battery_level: 87,
            voltage: 4.12,
            channel_utilization: 12.5,
            air_util_tx: 2.1
        }
    })).finish();
    const telObj = Telemetry.toObject(Telemetry.decode(telBytes), { enums: String, defaults: true });
    assert.equal(telObj.device_metrics.battery_level, 87);
    assert.ok(Math.abs(telObj.device_metrics.voltage - 4.12) < 0.001);
    assert.ok(Math.abs(telObj.device_metrics.channel_utilization - 12.5) < 0.001);
    assert.ok(Math.abs(telObj.device_metrics.air_util_tx - 2.1) < 0.001);

    // 4. NODEINFO_APP
    const userBytes = User.encode(User.create({
        id: '!12345678',
        long_name: 'Taipei Repeater',
        short_name: 'TPE1',
        hw_model: 43, // HELTEC_V3
        role: 2       // ROUTER
    })).finish();
    const userObj = User.toObject(User.decode(userBytes), { enums: String, defaults: true });
    assert.equal(userObj.id, '!12345678');
    assert.equal(userObj.long_name, 'Taipei Repeater');
    assert.equal(userObj.short_name, 'TPE1');
    assert.equal(userObj.role, 'ROUTER');

    // 5. TRACEROUTE_APP
    const trBytes = RouteDiscovery.encode(RouteDiscovery.create({
        route: [0x11111111, 0x22222222],
        snr_towards: [24, -12]
    })).finish();
    const trObj = RouteDiscovery.toObject(RouteDiscovery.decode(trBytes), { enums: String, defaults: true });
    assert.deepEqual(trObj.route, [0x11111111, 0x22222222]);
    assert.deepEqual(trObj.snr_towards, [24, -12]);
});

test('Data Accuracy 2: computeHopAnalysis produces exact weighted averages and diagnostic recommendation on synthetic SQLite DB', async () => {
    const db = new sqlite3.Database(':memory:');
    const run = (sql, params = []) => new Promise((resolve, reject) => {
        db.run(sql, params, (err) => (err ? reject(err) : resolve()));
    });

    await run(`CREATE TABLE packet_logs (id INTEGER PRIMARY KEY, timestamp DATETIME, hops_away INTEGER, hop_start INTEGER, hop_limit INTEGER)`);
    await run(`CREATE TABLE nodes (node_id TEXT PRIMARY KEY, hop_limit INTEGER, last_seen DATETIME)`);

    // 2 packets @ 0 hops, 3 packets @ 1 hop, 5 packets @ 3 hops => (0*2 + 1*3 + 3*5)/10 = 1.8
    for (let i = 0; i < 2; i++) await run(`INSERT INTO packet_logs (timestamp, hops_away) VALUES (datetime('now'), 0)`);
    for (let i = 0; i < 3; i++) await run(`INSERT INTO packet_logs (timestamp, hop_start, hop_limit) VALUES (datetime('now'), 3, 2)`);
    for (let i = 0; i < 5; i++) await run(`INSERT INTO packet_logs (timestamp, hops_away) VALUES (datetime('now'), 3)`);

    // 4 nodes @ hop_limit=5, 1 node @ hop_limit=3 => (20 + 3)/5 = 4.6
    for (let i = 0; i < 4; i++) await run(`INSERT INTO nodes VALUES ('!n${i}', 5, datetime('now'))`);
    await run(`INSERT INTO nodes VALUES ('!n4', 3, datetime('now'))`);

    const analysis = await new Promise((resolve, reject) => {
        computeHopAnalysis(db, (err, res) => (err ? reject(err) : resolve(res)));
    });

    assert.equal(analysis.avgActualHops, 1.8);
    assert.equal(analysis.avgConfiguredHops, 4.6);
    assert.equal(analysis.diff, 2.8);
    assert.ok(analysis.recommendation.includes('網路診斷提醒'));

    await new Promise((r) => db.close(r));
});

