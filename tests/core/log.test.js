import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/sandbox.js';

function load() {
    const lines = [];
    const fake = {};
    ['log', 'debug', 'info', 'warn', 'error'].forEach((n) => {
        fake[n] = (s) => lines.push([n, s]);
    });
    const ctx = loadScripts(['src/core/log.js'], { console: fake });
    return { log: ctx.JellyfinTizen.log, lines };
}

test('masks sensitive query values and keeps parameter names', () => {
    const { log } = load();
    assert.equal(
        log.redact('http://h/v.m3u8?api_key=abc&MediaSourceId=x&PlaySessionId=p1&DeviceId=d'),
        'http://h/v.m3u8?api_key=***&MediaSourceId=x&PlaySessionId=***&DeviceId=***'
    );
});

test('masks case-insensitive names', () => {
    const { log } = load();
    assert.equal(log.redact('a?ApiKey=1&b=2'), 'a?ApiKey=***&b=2');
    assert.equal(log.redact('X-Emby-Token=abc'), 'X-Emby-Token=***');
    assert.equal(log.redact('x-mediabrowser-token: abc'), 'x-mediabrowser-token: ***');
});

test('masks header-style authorization text', () => {
    const { log } = load();
    const out = log.redact('Authorization: MediaBrowser Token="abc", Client="Tizen", DeviceId="dev1"');
    assert.equal(out, 'Authorization: MediaBrowser Token="***", Client="Tizen", DeviceId="***"');
    const x = log.redact('X-Emby-Authorization: MediaBrowser Client="a", Token="zzz"');
    assert.ok(!x.includes('zzz'));
    assert.ok(x.includes('Client="a"'));
    assert.ok(!log.redact('Authorization: Bearer secret123').includes('secret123'));
});

test('serialises and masks objects', () => {
    const { log } = load();
    const out = log.redact({ Authorization: 'MediaBrowser Token="t"', ok: 1 });
    assert.ok(!out.includes('t"'));
    assert.ok(out.includes('"ok":1'));
    const nested = log.redact({ a: { PlaySessionId: 'p9', url: 'x?api_key=k1' } });
    assert.ok(!nested.includes('p9') && !nested.includes('k1'));
});

test('never throws', () => {
    const { log } = load();
    const o = {};
    o.self = o;
    assert.equal(typeof log.redact(o), 'string');
    assert.equal(typeof log.redact(undefined), 'string');
    assert.equal(typeof log.redact(null), 'string');
    assert.equal(typeof log.redact(function () {}), 'string');
    assert.ok(log.redact(new Error('bad api_key=zz')).indexOf('zz') < 0);
});

test('ring buffer keeps the last 500 entries', () => {
    const { log } = load();
    log.setEnabled(true);
    for (let i = 0; i < 501; i++) log.debug('t', 'm' + i);
    const e = log.entries();
    assert.equal(e.length, 500);
    assert.equal(e[0].msg, 'm1');
    assert.equal(e[499].msg, 'm500');
    assert.deepEqual(Object.keys(e[0]).sort(), ['level', 'msg', 't', 'tag']);
});

test('disabled debug and info are no-ops, warn and error still reach console redacted', () => {
    const { log, lines } = load();
    assert.equal(log.isEnabled(), false);
    log.debug('t', 'x');
    log.info('t', 'x');
    assert.equal(log.entries().length, 0);
    assert.equal(lines.length, 0);
    log.warn('net', 'failed ?api_key=abc');
    log.error('net', 'boom', { Token: 'q' });
    assert.equal(lines.length, 2);
    assert.equal(lines[0][0], 'warn');
    assert.equal(lines[0][1], '[net] failed ?api_key=***');
    assert.ok(!lines[1][1].includes('"q"'));
    assert.equal(log.entries().length, 2);
});

test('enabled debug writes tag and message to console', () => {
    const { log, lines } = load();
    log.setEnabled(true);
    log.debug('p', 'hello', { n: 1 });
    assert.deepEqual(lines[0], ['debug', '[p] hello {"n":1}']);
});

test('masks whole subtree under a sensitive key', () => {
    const { log } = load();
    const out = log.redact({ token: ['abc1'], Token: { value: 'x2' }, Authorization: { v: 'y3' }, DeviceId: { v: 'd2' }, keep: 1 });
    ['abc1', 'x2', 'y3', 'd2'].forEach((v) => assert.ok(!out.includes(v), v));
    assert.ok(out.includes('"keep":1'));
});

test('masks compound and prefixed names', () => {
    const { log } = load();
    const text = 'refresh_token=RT1&client_secret=CS1&xAccessToken=S2&SessionId=S3&session_token=S4&pw=P5&Cookie: a=S6';
    const out = log.redact(text);
    ['RT1', 'CS1', 'S2', 'S3', 'S4', 'P5', 'S6'].forEach((v) => assert.ok(!out.includes(v), v));
    const obj = log.redact({ id_token: 'S7', client_secret: 'S8', ok: 1 });
    assert.ok(!obj.includes('S7') && !obj.includes('S8'));
    assert.equal(log.redact('MediaSourceId=a&ItemId=b&Static=true&Client=c&Version=1'), 'MediaSourceId=a&ItemId=b&Static=true&Client=c&Version=1');
});

test('masks bare Bearer/Basic and non-MediaBrowser Authorization schemes', () => {
    const { log } = load();
    assert.ok(!log.redact('sent Bearer tok123 ok').includes('tok123'));
    assert.ok(!log.redact('got Basic dXNlcjpw ok').includes('dXNlcjpw'));
    const d = log.redact('Authorization: Digest username="u", response="S9"');
    assert.ok(!d.includes('S9') && !d.includes('"u"'));
});

test('unterminated and escaped quotes do not leak', () => {
    const { log } = load();
    assert.ok(!log.redact('Token="abc15').includes('abc15'));
    const e = log.redact('{"token":"ab\\"cd4"}');
    assert.ok(!e.includes('cd4') && !e.includes('ab'));
});

test('percent-encoded separator is masked', () => {
    const { log } = load();
    assert.ok(!log.redact('http://a/?u=http%3A%2F%2Fh%2Fv%3Fapi_key%3Dabc3%26x%3D1').includes('abc3'));
});

test('errors from the host realm keep their redacted message', () => {
    const { log } = load();
    const out = log.redact(new Error('bad api_key=zz'));
    assert.ok(out.includes('bad api_key=***'), out);
});

test('redactUrl keeps only last segment and redacted query', () => {
    const { log } = load();
    assert.equal(log.redactUrl('http://192.168.1.5:8096/Videos/abc/master.m3u8?api_key=k&Static=true'), '.../master.m3u8?api_key=***&Static=true');
    assert.equal(log.redactUrl('http://192.168.1.5:8096/tvhls/sess1/seg.ts'), '.../seg.ts');
    assert.equal(log.redactUrl(42), '');
    assert.equal(log.redactUrl(undefined), '');
});

test('tag is masked', () => {
    const { log, lines } = load();
    log.warn('x?api_key=TG1', 'm');
    assert.ok(!lines[0][1].includes('TG1'));
    assert.ok(!log.entries()[0].tag.includes('TG1'));
});

test('long untrusted input is redacted in linear time', () => {
    const { log } = load();
    const cases = [
        () => log.redact('a'.repeat(100000)),
        () => log.redact('token'.repeat(20000)),
        () => log.redactUrl('http://h/' + 'a'.repeat(100000)),
        () => log.redactUrl('http://h/p?' + 'a=b&'.repeat(25000)),
        () => log.redact('a '.repeat(50000)),
        () => log.redact('authorization:'.repeat(8000))
    ];
    cases.forEach((run, i) => {
        const start = Date.now();
        run();
        const ms = Date.now() - start;
        assert.ok(ms < 200, 'case ' + i + ' took ' + ms + ' ms');
    });
});

test('values do not swallow closing braces and nested urls are still masked', () => {
    const { log } = load();
    assert.equal(log.redact('{"key":null,"token":null}'), '{"key":***,"token":***}');
    assert.equal(log.redact('[{"token":1}]'), '[{"token":***}]');
    assert.ok(!log.redact('url=http://h/?api_key=NEST1&x=1').includes('NEST1'));
    assert.ok(!log.redact('next=a&token=T2').includes('T2'));
});

test('masking is linear on repeated name=name input, without the length cap', () => {
    const { log } = load();
    const cases = [
        () => log.redactUncapped('a='.repeat(50000)),
        () => log.redactUncapped('x:'.repeat(50000)),
        () => log.redactUncapped('a=\\'.repeat(33333) + '"'),
        () => log.redactUrlUncapped('http://h/?' + 'a='.repeat(50000)),
        () => log.redactUncapped('a=b&token=x&'.repeat(10000))
    ];
    cases.forEach((run, i) => {
        const start = Date.now();
        run();
        const ms = Date.now() - start;
        assert.ok(ms < 200, 'case ' + i + ' took ' + ms + ' ms');
    });
});

test('public API caps strings at 4096 chars with a marker', () => {
    const { log } = load();
    const out = log.redact('z'.repeat(10000));
    assert.equal(out, 'z'.repeat(4096) + '…[+5904 chars]');
    assert.equal(log.redact('short'), 'short');
    const url = log.redactUrl('http://h/p?' + 'q'.repeat(9000));
    assert.ok(url.length < 4200 && url.indexOf('[+') > 0);
    const obj = log.redact({ a: 'y'.repeat(9000) });
    assert.ok(obj.length < 4200 && obj.indexOf('[+') > 0);
    const start = Date.now();
    log.redact('a='.repeat(50000));
    log.redactUrl('http://h/?' + 'a='.repeat(50000));
    assert.ok(Date.now() - start < 200);
});

test('a secret cut in half by the cap is still masked', () => {
    const { log } = load();
    const out = log.redact('x'.repeat(4080) + '?api_key=SECRETSECRETSECRET');
    assert.ok(out.indexOf('SECRE') < 0, out.slice(4070));
    assert.ok(out.indexOf('api_key=***') > 0);
    assert.ok(out.endsWith('chars]'));
});
