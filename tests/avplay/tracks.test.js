import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadScripts } from '../helpers/sandbox.js';

function load() {
    const ctx = loadScripts(['src/core/log.js', 'src/avplay/tracks.js']);
    return ctx.JellyfinTizen.avplayTracks;
}

// Results come from the sandbox realm; a JSON round trip makes them comparable here.
function plain(v) {
    return v === null ? null : JSON.parse(JSON.stringify(v));
}

function video(index) {
    return { Index: index, Type: 'Video', Codec: 'h264' };
}

function audio(index, codec, language) {
    const s = { Index: index, Type: 'Audio', Codec: codec };
    if (language !== undefined) s.Language = language;
    return s;
}

function nativeAudio(index, extra) {
    return { index: index, type: 'AUDIO', extra_info: JSON.stringify(extra || {}) };
}

test('five AC3 tracks map to native 0-4 in order', () => {
    const tracks = load();
    const streams = [video(0), audio(1, 'ac3', 'eng'), audio(2, 'ac3', 'ger'), audio(3, 'ac3', 'fre'),
        audio(4, 'ac3', 'spa'), audio(5, 'ac3', 'ita')];
    const native = [{ index: 0, type: 'VIDEO', extra_info: '{}' }].concat(['eng', 'ger', 'fre', 'spa', 'ita']
        .map((lang, i) => nativeAudio(i, { language: lang, fourCC: 'ac-3' })));
    const map = tracks.mapAudio(streams, native, ['ac3', 'aac']);
    assert.deepEqual(plain(map), { byJellyfinIndex: { 1: 0, 2: 1, 3: 2, 4: 3, 5: 4 } });
});

test('an unplayable TrueHD stream is skipped, so the AC3 stream maps to native 0', () => {
    const tracks = load();
    const streams = [video(0), audio(1, 'truehd', 'eng'), audio(2, 'ac3', 'eng')];
    const native = [{ index: 0, type: 'VIDEO', extra_info: '{}' }, nativeAudio(0, { language: 'eng', fourCC: 'ac-3' })];
    assert.deepEqual(plain(tracks.mapAudio(streams, native, ['ac3', 'aac'])), { byJellyfinIndex: { 2: 0 } });
});

test('a language mismatch gives no mapping', () => {
    const tracks = load();
    const streams = [audio(1, 'ac3', 'eng'), audio(2, 'ac3', 'ger')];
    const native = [nativeAudio(0, { language: 'ger' }), nativeAudio(1, { language: 'eng' })];
    assert.equal(tracks.mapAudio(streams, native, ['ac3']), null);
});

test('a count mismatch gives no mapping', () => {
    const tracks = load();
    const streams = [audio(1, 'ac3', 'eng'), audio(2, 'aac', 'ger')];
    assert.equal(tracks.mapAudio(streams, [nativeAudio(0, { language: 'eng' })], ['ac3', 'aac']), null);
});

test('und, empty or missing languages are not compared', () => {
    const tracks = load();
    const streams = [audio(1, 'aac', 'und'), audio(2, 'aac', ''), audio(3, 'aac')];
    const native = [nativeAudio(0, { language: 'eng' }), nativeAudio(1, { language: 'ger' }), nativeAudio(2, { language: 'UND' })];
    assert.deepEqual(plain(tracks.mapAudio(streams, native, ['aac'])), { byJellyfinIndex: { 1: 0, 2: 1, 3: 2 } });
});

test('languages compare case-insensitively', () => {
    const tracks = load();
    const map = tracks.mapAudio([audio(1, 'aac', 'ENG')], [nativeAudio(0, { language: 'eng' })], ['aac']);
    assert.deepEqual(plain(map), { byJellyfinIndex: { 1: 0 } });
});

test('a 2-letter code maps to the same language in 3 letters', () => {
    const tracks = load();
    const map = tracks.mapAudio([audio(1, 'aac', 'eng'), audio(2, 'aac', 'ger')],
        [nativeAudio(0, { language: 'en' }), nativeAudio(1, { language: 'de' })], ['aac']);
    assert.deepEqual(plain(map), { byJellyfinIndex: { 1: 0, 2: 1 } });
});

test('a 2-letter code for another language gives no mapping', () => {
    const tracks = load();
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'ger')], [nativeAudio(0, { language: 'en' })], ['aac']), null);
});

test('bibliographic and terminology 3-letter codes are the same language', () => {
    const tracks = load();
    const streams = [audio(1, 'aac', 'ger'), audio(2, 'aac', 'fre'), audio(3, 'aac', 'chi')];
    const native = [nativeAudio(0, { language: 'deu' }), nativeAudio(1, { language: 'fra' }), nativeAudio(2, { language: 'zho' })];
    assert.deepEqual(plain(tracks.mapAudio(streams, native, ['aac'])), { byJellyfinIndex: { 1: 0, 2: 1, 3: 2 } });
});

test('unknown codes that differ give no mapping', () => {
    const tracks = load();
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'yyy')], [nativeAudio(0, { language: 'xx' })], ['aac']), null);
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'yyy')], [nativeAudio(0, { language: 'zzz' })], ['aac']), null);
});

test('a language that is not a code is compared as written', () => {
    const tracks = load();
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'ger')], [nativeAudio(0, { language: 'English' })], ['aac']), null);
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'eng')], [nativeAudio(0, { language: 'English' })], ['aac']), null);
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'ger')], [nativeAudio(0, { language: 'ger/eng' })], ['aac']), null);
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'eng')], [nativeAudio(0, { language: 'unknown' })], ['aac']), null);
    // Identical strings after trimming and lowercasing name the same language.
    const same = tracks.mapAudio([audio(1, 'aac', 'English')], [nativeAudio(0, { language: ' ENGLISH ' })], ['aac']);
    assert.deepEqual(plain(same), { byJellyfinIndex: { 1: 0 } });
});

test('a numeric language gives no mapping', () => {
    const tracks = load();
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'eng')], [nativeAudio(0, { language: 7 })], ['aac']), null);
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'eng')], [nativeAudio(0, { language: '123' })], ['aac']), null);
    assert.equal(tracks.mapAudio([audio(1, 'aac', 'eng')], [nativeAudio(0, { language: true })], ['aac']), null);
});

test('only und, zxx, mis, empty and missing languages count as absent', () => {
    const tracks = load();
    const streams = [audio(1, 'aac', 'zxx'), audio(2, 'aac', 'eng'), audio(3, 'aac', 'eng')];
    const native = [nativeAudio(0, { language: 'ger' }), nativeAudio(1, { language: 'MIS' }), nativeAudio(2, { language: null })];
    assert.deepEqual(plain(tracks.mapAudio(streams, native, ['aac'])), { byJellyfinIndex: { 1: 0, 2: 1, 3: 2 } });
});

test('a region subtag resolves through the primary code', () => {
    const tracks = load();
    const map = tracks.mapAudio([audio(1, 'aac', 'eng'), audio(2, 'aac', 'por')],
        [nativeAudio(0, { language: 'en-US' }), nativeAudio(1, { language: 'pt_BR' })], ['aac']);
    assert.deepEqual(plain(map), { byJellyfinIndex: { 1: 0, 2: 1 } });
});

test('added B/T groups and the Norwegian group resolve to one language', () => {
    const tracks = load();
    const pairs = [['per', 'fas'], ['wel', 'cym'], ['baq', 'eus'], ['alb', 'sqi'], ['arm', 'hye'], ['geo', 'kat'],
        ['mac', 'mkd'], ['mao', 'mri'], ['may', 'msa'], ['bur', 'mya'], ['tib', 'bod'], ['nor', 'nob'],
        ['nor', 'nno'], ['no', 'nob']];
    const streams = pairs.map((p, i) => audio(i + 1, 'aac', p[0]));
    const native = pairs.map((p, i) => nativeAudio(i, { language: p[1] }));
    const expected = {};
    pairs.forEach((p, i) => { expected[i + 1] = i; });
    assert.deepEqual(plain(tracks.mapAudio(streams, native, ['aac'])), { byJellyfinIndex: expected });
});

test('codecs compare case-insensitively against the playable list', () => {
    const tracks = load();
    const map = tracks.mapAudio([audio(1, 'AC3', 'eng')], [nativeAudio(0, { fourCC: 'AC-3' })], ['ac3']);
    assert.deepEqual(plain(map), { byJellyfinIndex: { 1: 0 } });
});

test('a known codec whose fourCC names another codec gives no mapping', () => {
    const tracks = load();
    const map = tracks.mapAudio([audio(1, 'aac', 'eng')], [nativeAudio(0, { language: 'eng', fourCC: 'ec-3' })], ['aac', 'eac3']);
    assert.equal(map, null);
});

test('an unknown fourCC or codec skips the codec cross-check', () => {
    const tracks = load();
    const streams = [audio(1, 'aac', 'eng'), audio(2, 'opus', 'eng')];
    const native = [nativeAudio(0, { fourCC: 'xyz1' }), nativeAudio(1, { fourCC: 'opus' })];
    assert.deepEqual(plain(tracks.mapAudio(streams, native, ['aac', 'opus'])), { byJellyfinIndex: { 1: 0, 2: 1 } });
});

test('invalid or missing extra_info gives no mapping', () => {
    const tracks = load();
    const streams = [audio(1, 'aac', 'eng')];
    assert.equal(tracks.mapAudio(streams, [{ index: 0, type: 'AUDIO', extra_info: '{not json' }], ['aac']), null);
    assert.equal(tracks.mapAudio(streams, [{ index: 0, type: 'AUDIO' }], ['aac']), null);
    assert.equal(tracks.mapAudio(streams, [{ index: 0, type: 'AUDIO', extra_info: '"text"' }], ['aac']), null);
});

test('malformed inputs give no mapping', () => {
    const tracks = load();
    const streams = [audio(1, 'aac', 'eng')];
    assert.equal(tracks.mapAudio(null, [nativeAudio(0)], ['aac']), null);
    assert.equal(tracks.mapAudio(streams, null, ['aac']), null);
    assert.equal(tracks.mapAudio(streams, [nativeAudio(0)], null), null);
    assert.equal(tracks.mapAudio(streams, [nativeAudio('0')], ['aac']), null);
    assert.equal(tracks.mapAudio([{ Index: '1', Type: 'Audio', Codec: 'aac' }], [nativeAudio(0)], ['aac']), null);
    assert.equal(tracks.mapAudio([video(0)], [], ['aac']), null);
});

test('playable codecs come from the Video direct play profiles for the container', () => {
    const tracks = load();
    const profile = JSON.parse(fs.readFileSync('tests/fixtures/profile-12.4.json', 'utf8'));
    assert.deepEqual(plain(tracks.playableAudioCodecs(profile, 'ts')), ['aac', 'ac3', 'eac3', 'mp3']);
    assert.deepEqual(plain(tracks.playableAudioCodecs(profile, 'MOV,MP4,M4A')),
        ['aac', 'ac3', 'eac3', 'mp3', 'mp2', 'pcm_s16le', 'pcm_s24le', 'aac_latm', 'vorbis']);
});

test('playable codecs are null when the profile cannot say', () => {
    const tracks = load();
    const profile = JSON.parse(fs.readFileSync('tests/fixtures/profile-12.4.json', 'utf8'));
    assert.equal(tracks.playableAudioCodecs(profile, 'flv'), null);
    assert.equal(tracks.playableAudioCodecs(profile, ''), null);
    assert.equal(tracks.playableAudioCodecs(null, 'mkv'), null);
    assert.equal(tracks.playableAudioCodecs({ DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv' }] }, 'mkv'), null);
});
