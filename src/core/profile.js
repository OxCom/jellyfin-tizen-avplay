(function () {
    'use strict';

    var root = window.JellyfinTizen = window.JellyfinTizen || {};

    var LEGACY_VIDEO_CONTAINERS = ['mp4', 'm4v', 'ts', 'mpegts'];
    var LEGACY_AUDIO_CODECS = ['aac', 'mp3'];
    var MAX_BITRATE = { legacy: 12000000, compat: 8000000 };
    var ENCODE_SUBTITLES = ['ass', 'ssa', 'pgssub', 'dvdsub', 'dvbsub', 'vobsub', 'sub'];

    function cond(condition, property, value) {
        return { Condition: condition, Property: property, Value: value, IsRequired: false };
    }

    // jellyfin-web sends its own MaxStreamingBitrate with every request, which overrides the
    // profile's, so the cap also has to sit on the codec where the server checks it per stream.
    function h264Conditions(cap) {
        return [
            cond('EqualsAny', 'VideoProfile', 'main|constrained baseline|baseline'),
            cond('LessThanEqual', 'VideoLevel', '41'),
            cond('LessThanEqual', 'Width', '1920'),
            cond('LessThanEqual', 'Height', '1080'),
            cond('LessThanEqual', 'VideoFramerate', '30'),
            cond('LessThanEqual', 'VideoBitDepth', '8'),
            cond('EqualsAny', 'VideoRangeType', 'SDR'),
            cond('NotEquals', 'IsAnamorphic', 'true'),
            cond('LessThanEqual', 'VideoBitrate', String(cap))
        ];
    }

    function subtitleProfiles() {
        var list = [
            { Format: 'srt', Method: 'External' },
            { Format: 'subrip', Method: 'External' },
            { Format: 'vtt', Method: 'External' }
        ];
        var i;
        for (i = 0; i < ENCODE_SUBTITLES.length; i++) {
            list.push({ Format: ENCODE_SUBTITLES[i], Method: 'Encode' });
        }
        return list;
    }

    function split(value) {
        return value ? String(value).split(',') : [];
    }

    function pick(values, allowed) {
        var out = [];
        var i;
        for (i = 0; i < values.length; i++) {
            if (allowed.indexOf(values[i]) !== -1) {
                out.push(values[i]);
            }
        }
        return out;
    }

    function restrictDirectPlay(list) {
        var out = [];
        var i;
        var entry;
        var containers;
        var audio;
        var video;
        for (i = 0; i < (list || []).length; i++) {
            entry = list[i];
            if (entry.Type !== 'Video') {
                out.push(entry);
                continue;
            }
            video = split(entry.VideoCodec);
            audio = pick(split(entry.AudioCodec), LEGACY_AUDIO_CODECS);
            containers = pick(split(entry.Container), LEGACY_VIDEO_CONTAINERS);
            if (video.indexOf('h264') === -1 || !audio.length || !containers.length) {
                continue;
            }
            entry.Container = containers.join(',');
            entry.VideoCodec = 'h264';
            entry.AudioCodec = audio.join(',');
            out.push(entry);
        }
        return out;
    }

    function legacyTranscodingProfile() {
        return {
            Container: 'ts',
            Type: 'Video',
            VideoCodec: 'h264',
            AudioCodec: 'aac',
            Context: 'Streaming',
            Protocol: 'hls',
            MaxAudioChannels: '2',
            MinSegments: '1',
            BreakOnNonKeyFrames: false,
            SegmentLength: 3
        };
    }

    // On a UE48JU6050 (Tizen 2.3) AVPlay never finished prepareAsync for Jellyfin HLS, with or
    // without a proxy, while a progressive TS transcode played at once. A seek in it restarts the
    // transcode: jellyfin-web's playbackManager does that when the player's seekable() is false.
    function progressiveTranscodingProfile() {
        return {
            Container: 'ts',
            Type: 'Video',
            VideoCodec: 'h264',
            AudioCodec: 'aac',
            Context: 'Streaming',
            Protocol: 'http',
            MaxAudioChannels: '2'
        };
    }

    // The first Video entry is replaced in place; further Video entries are dropped.
    function restrictTranscoding(list, make) {
        var out = [];
        var placed = false;
        var i;
        for (i = 0; i < (list || []).length; i++) {
            if (list[i].Type !== 'Video') {
                out.push(list[i]);
            } else if (!placed) {
                placed = true;
                out.push(make());
            }
        }
        if (!placed) {
            out.push(make());
        }
        return out;
    }

    function restrictCodecProfiles(list, cap) {
        var out = list || [];
        var haveH264 = false;
        var haveAac = false;
        var i;
        var entry;
        for (i = 0; i < out.length; i++) {
            entry = out[i];
            if (entry.Type === 'Video' && entry.Codec === 'h264') {
                entry.Conditions = h264Conditions(cap);
                haveH264 = true;
            } else if (entry.Type === 'VideoAudio' && entry.Codec === 'aac') {
                entry.Conditions = (entry.Conditions || []).filter(function (c) {
                    return c.Property !== 'AudioChannels';
                });
                entry.Conditions.push(cond('LessThanEqual', 'AudioChannels', '2'));
                haveAac = true;
            }
        }
        if (!haveH264) {
            out.push({ Type: 'Video', Codec: 'h264', Conditions: h264Conditions(cap) });
        }
        if (!haveAac) {
            out.push({
                Type: 'VideoAudio',
                Codec: 'aac',
                Conditions: [cond('LessThanEqual', 'AudioChannels', '2')]
            });
        }
        return out;
    }

    // Plain JSON data only, so a JSON round trip is a faithful deep clone.
    function clone(value) {
        return JSON.parse(JSON.stringify(value));
    }

    // options.progressive swaps the video transcoding for progressive TS, whatever the preset.
    function apply(profile, preset, options) {
        var out = clone(profile);
        var cap = MAX_BITRATE[preset];
        var progressive = !!(options && options.progressive);

        if (preset !== 'legacy' && preset !== 'compat' && preset !== 'modern') {
            throw new Error('Unknown preset: ' + preset);
        }

        if (progressive) {
            out.TranscodingProfiles = restrictTranscoding(out.TranscodingProfiles, progressiveTranscodingProfile);
        } else if (preset === 'legacy' || preset === 'compat') {
            out.TranscodingProfiles = restrictTranscoding(out.TranscodingProfiles, legacyTranscodingProfile);
        }

        if (preset === 'legacy' || preset === 'compat') {
            out.DirectPlayProfiles = restrictDirectPlay(out.DirectPlayProfiles);
            out.CodecProfiles = restrictCodecProfiles(out.CodecProfiles, cap);
            out.MaxStreamingBitrate = typeof out.MaxStreamingBitrate === 'number'
                ? Math.min(out.MaxStreamingBitrate, cap)
                : cap;
        }

        out.SubtitleProfiles = subtitleProfiles();
        return out;
    }

    root.profile = { apply: apply };
}());
