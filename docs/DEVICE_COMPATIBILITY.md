# Device compatibility

This matrix lists only results a person observed on a real TV. Nothing here comes from the
automated tests. Rows marked "manual tvjs test, before plugin" were run by the owner (no exact dates given) with the
`tvjs` remote JavaScript tool before this plugin existed. They describe the TV's media stack, not
the plugin.

Results of the plugin itself are added only from the owner's runs of the scripts in
[TESTING.md](TESTING.md). Until then the plugin has no rows.

`capabilities()` reports whether `getSubState` and `getVideoSize` exist on a TV, but no code path
uses them yet. `onerrormsg` and a UHD display path are not implemented. The Modern preset exists
in the device profile code and is untested on a device.

| Device | Tizen | Engine | Preset | Media | Result | Date |
|---|---|---|---|---|---|---|
| UE48JU6050UXZG | 2.3.0 | HTML5, via Jellyfin | n/a | HLS MPEG-TS, H.264 Main 4.1, AAC | Fails to start (manual tvjs test, before plugin) | before 2026-12-30 |
| UE48JU6050UXZG | 2.3.0 | HTML5, standalone | n/a | HLS MPEG-TS, H.264 Main 4.1, AAC | Stalls (manual tvjs test, before plugin) | before 2026-12-30 |
| UE48JU6050UXZG | 2.3.0 | AVPlay | n/a | HLS MPEG-TS, H.264 Main 4.1, AAC | Video and audio, occasional stutter, video initially hidden behind the UI (manual tvjs test, before plugin) | before 2026-12-30 |
| UE48JU6050UXZG | 2.3.0 | Custom MSE | n/a | fMP4 | Works, then freezes (manual tvjs test, before plugin) | before 2026-12-30 |
| UE48JU6050UXZG | 2.3.0 | HTML5 | n/a | Progressive MP4, faststart | Works (manual tvjs test, before plugin) | before 2026-12-30 |
| UE48JU6050UXZG | 2.3.0 | HTML5 | n/a | fMP4, empty_moov + default_base_moof | Video, no audio (manual tvjs test, before plugin) | before 2026-12-30 |
| UE48JU6050UXZG | 2.3.0 | HTML5 | n/a | fMP4, frag_keyframe + delay_moov | Video and audio (manual tvjs test, before plugin) | before 2026-12-30 |
| UE48JU6050UXZG | 2.3.0 | HTML5 | n/a | MP4 with Range and Content-Length | Works, slow start (manual tvjs test, before plugin) | before 2026-12-30 |
| UE48JU6050UXZG | 2.3.0 | HTML5 | n/a | Virtual MP4 proxy | Stutter, no seeking (manual tvjs test, before plugin) | before 2026-12-30 |
