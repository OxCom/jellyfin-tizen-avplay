// The fixture tests/fixtures/profile-12.4.json is hand-built in the shape of jellyfin-web
// release-12.z src/scripts/browserDeviceProfile.js output for a Tizen TV. It was not captured
// from a device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadScripts } from '../helpers/sandbox.js';

const fixture = JSON.parse(fs.readFileSync('tests/fixtures/profile-12.4.json', 'utf8'));
const ctx = loadScripts(['src/core/profile.js']);
const profile = ctx.JellyfinTizen.profile;
const run = (preset) => JSON.parse(JSON.stringify(profile.apply(JSON.parse(JSON.stringify(fixture)), preset)));

const c = (Condition, Property, Value) => ({ Condition, Property, Value, IsRequired: false });
const subtitles = [
    { Format: 'srt', Method: 'External' },
    { Format: 'subrip', Method: 'External' },
    { Format: 'vtt', Method: 'External' },
    ...['ass', 'ssa', 'pgssub', 'dvdsub', 'dvbsub', 'vobsub', 'sub'].map((Format) => ({ Format, Method: 'Encode' }))
];

for (const [preset, bitrate] of [['legacy', 12000000], ['compat', 8000000]]) {
    test(preset + ' video transcoding is a single h264 ts hls profile', () => {
        const out = run(preset);
        const video = out.TranscodingProfiles.filter((t) => t.Type === 'Video');
        assert.deepEqual(video, [{
            Container: 'ts', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac', Context: 'Streaming',
            Protocol: 'hls', MaxAudioChannels: '2', MinSegments: '1', BreakOnNonKeyFrames: false, SegmentLength: 3
        }]);
        const audioIn = fixture.TranscodingProfiles.filter((t) => t.Type === 'Audio');
        assert.deepEqual(out.TranscodingProfiles.filter((t) => t.Type === 'Audio'), audioIn);
    });

    test(preset + ' direct play video entries are exactly the h264 aac/mp3 mp4 and ts ones', () => {
        const out = run(preset);
        assert.deepEqual(out.DirectPlayProfiles.filter((d) => d.Type === 'Video'), [
            { Container: 'mp4,m4v', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac,mp3' },
            { Container: 'ts,mpegts', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac,mp3' }
        ]);
        assert.equal(out.DirectPlayProfiles.filter((d) => d.Type === 'Audio').length,
            fixture.DirectPlayProfiles.filter((d) => d.Type === 'Audio').length);
    });

    test(preset + ' codec profiles and bitrate', () => {
        const out = run(preset);
        const h264 = out.CodecProfiles.find((p) => p.Type === 'Video' && p.Codec === 'h264');
        assert.deepEqual(h264.Conditions, [
            c('EqualsAny', 'VideoProfile', 'main|constrained baseline|baseline'),
            c('LessThanEqual', 'VideoLevel', '41'),
            c('LessThanEqual', 'Width', '1920'),
            c('LessThanEqual', 'Height', '1080'),
            c('LessThanEqual', 'VideoFramerate', '30'),
            c('LessThanEqual', 'VideoBitDepth', '8'),
            c('EqualsAny', 'VideoRangeType', 'SDR'),
            c('NotEquals', 'IsAnamorphic', 'true'),
            c('LessThanEqual', 'VideoBitrate', String(bitrate))
        ]);
        const aac = out.CodecProfiles.find((p) => p.Type === 'VideoAudio' && p.Codec === 'aac');
        const channels = aac.Conditions.filter((x) => x.Property === 'AudioChannels');
        assert.deepEqual(channels, [c('LessThanEqual', 'AudioChannels', '2')]);
        assert.ok(aac.Conditions.some((x) => x.Property === 'IsSecondaryAudio'));
        assert.deepEqual(out.CodecProfiles.find((p) => p.Codec === 'hevc'),
            fixture.CodecProfiles.find((p) => p.Codec === 'hevc'));
        assert.equal(out.MaxStreamingBitrate, bitrate);
        assert.deepEqual(out.SubtitleProfiles, subtitles);
    });

    test(preset + ' keeps a lower existing bitrate and adds missing codec profiles', () => {
        const input = { MaxStreamingBitrate: 5000000, CodecProfiles: [] };
        const out = JSON.parse(JSON.stringify(profile.apply(input, preset)));
        assert.deepEqual(out.TranscodingProfiles, [{
            Container: 'ts', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac', Context: 'Streaming',
            Protocol: 'hls', MaxAudioChannels: '2', MinSegments: '1', BreakOnNonKeyFrames: false, SegmentLength: 3
        }]);
        assert.equal(out.MaxStreamingBitrate, 5000000);
        const h264 = out.CodecProfiles.find((p) => p.Type === 'Video' && p.Codec === 'h264');
        assert.deepEqual(h264.Conditions.filter((x) => x.Property === 'VideoBitrate'),
            [c('LessThanEqual', 'VideoBitrate', String(bitrate))]);
        assert.ok(out.CodecProfiles.some((p) => p.Type === 'VideoAudio' && p.Codec === 'aac'));
    });
}

const PROGRESSIVE = {
    Container: 'ts', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac', Context: 'Streaming',
    Protocol: 'http', MaxAudioChannels: '2'
};
const runProgressive = (preset) => JSON.parse(JSON.stringify(
    profile.apply(JSON.parse(JSON.stringify(fixture)), preset, { progressive: true })
));

for (const preset of ['legacy', 'compat', 'modern']) {
    test(preset + ' with progressive has one progressive ts video transcoding profile and keeps audio ones', () => {
        const out = runProgressive(preset);
        assert.deepEqual(out.TranscodingProfiles.filter((t) => t.Type === 'Video'), [PROGRESSIVE]);
        assert.deepEqual(
            out.TranscodingProfiles.filter((t) => t.Type !== 'Video'),
            fixture.TranscodingProfiles.filter((t) => t.Type !== 'Video')
        );
    });
}

test('progressive off, or no options, gives the same result as before', () => {
    for (const preset of ['legacy', 'compat', 'modern']) {
        const base = run(preset);
        const off = JSON.parse(JSON.stringify(profile.apply(JSON.parse(JSON.stringify(fixture)), preset, { progressive: false })));
        const empty = JSON.parse(JSON.stringify(profile.apply(JSON.parse(JSON.stringify(fixture)), preset, {})));
        assert.deepEqual(off, base);
        assert.deepEqual(empty, base);
    }
});

test('progressive does not mutate its input', () => {
    const input = JSON.parse(JSON.stringify(fixture));
    const before = JSON.stringify(input);
    profile.apply(input, 'legacy', { progressive: true });
    assert.equal(JSON.stringify(input), before);
});

test('progressive changes only the transcoding profiles', () => {
    for (const preset of ['legacy', 'compat', 'modern']) {
        const a = run(preset);
        const b = runProgressive(preset);
        delete a.TranscodingProfiles;
        delete b.TranscodingProfiles;
        assert.deepEqual(b, a);
    }
});

test('a profile without video transcoding gets the progressive one', () => {
    const input = JSON.parse(JSON.stringify(fixture));
    input.TranscodingProfiles = input.TranscodingProfiles.filter((t) => t.Type !== 'Video');
    const out = JSON.parse(JSON.stringify(profile.apply(input, 'modern', { progressive: true })));
    assert.deepEqual(out.TranscodingProfiles.filter((t) => t.Type === 'Video'), [PROGRESSIVE]);
});

test('modern leaves everything but subtitles unchanged', () => {
    const out = run('modern');
    assert.equal(out.DirectPlayProfiles.length, fixture.DirectPlayProfiles.length);
    assert.deepEqual({ ...out, SubtitleProfiles: null }, { ...fixture, SubtitleProfiles: null });
    assert.deepEqual(out.SubtitleProfiles, subtitles);
});

test('apply does not mutate its input', () => {
    const before = JSON.parse(JSON.stringify(fixture));
    ['legacy', 'compat', 'modern'].forEach((p) => profile.apply(fixture, p));
    assert.deepEqual(fixture, before);
});

test('unknown preset throws', () => {
    assert.throws(() => profile.apply(fixture, 'legcy'), /Unknown preset: legcy/);
    assert.throws(() => profile.apply(fixture), /Unknown preset/);
});
