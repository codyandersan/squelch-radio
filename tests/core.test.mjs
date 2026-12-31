import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { validateTargetUrl, isOriginAllowed, fetchWithValidatedRedirects } from '../worker/src/security.js';
import { readOneIcyBlock, parseIcyMetadataString, decodeIcyBytes } from '../worker/src/icy.js';
import { extractBestIconFromHtml } from '../worker/src/faviconProxy.js';
import {
  parseAiJsonResponse,
  parseDecisionResponse,
  DEFAULT_DECISIONS_MODEL,
  getAiStatus,
} from '../worker/src/aiClassify.js';
import {
  fixMojibake,
  decodeHtmlEntities,
  cleanRawStreamTitle,
  parseTrackString,
  classifyBroadcast,
  formatDisplayStationName,
  getStationInitials,
  hasNonLatinScript,
  looksLikeUnhandledMetadata,
} from '../src/utils/textClean.js';
import {
  splitArtists,
  stripTitleDecorations,
  isHighConfidenceTrackMatch,
  sanitizeDeepLinkUrl,
} from '../src/api/artwork.js';
import { filterAndDedupeStations } from '../src/api/radioBrowser.js';
import { clampInkColor, relativeLuminance, hexToRgb, pickCuratedInk } from '../src/ui/colorSampler.js';
import {
  UUID_RE,
  sanitizeHex,
  parseEdgeBroadcastTitle,
  renderLiveBadgeSvg,
  renderLiveOgSvg,
  extractYoutubeMusicCandidates,
  isStrictTrackMatch,
  lookupYoutubeMusicTrack,
} from '../worker/src/edgeExtras.js';
import worker from '../worker/src/index.js';
import { parseCustomStreamUrl, parsePlaylistText, exportStationsToM3u } from '../src/utils/playlist.js';
import { createLivePreviewProber } from '../src/api/edgeFeatures.js';
import { getIsoWeekKey, computeWeeklyReceipt } from '../src/ui/pressingReceipt.js';
import { renderNowPlayingPoster, renderListenModal, buildListenLinks } from '../src/ui/nowPlayingView.js';
import { renderSettingsView } from '../src/ui/drawers.js';
import { cleanPlainLyrics, extractAppleMusicLyrics, isLyricsMatch } from '../worker/src/lyrics.js';
import { exportCollectorPosterPng } from '../src/ui/posterStudio.js';
import { isEligibleSong, createScrobbleController } from '../src/api/scrobbler.js';

test('Worker SSRF & origin security blocks private/internal targets and allows valid streams', () => {
  assert.equal(validateTargetUrl('http://127.0.0.1:8000/stream').ok, false);
  assert.equal(validateTargetUrl('http://localhost:8000/live').ok, false);
  assert.equal(validateTargetUrl('http://169.254.169.254/latest/meta-data/').ok, false);
  assert.equal(validateTargetUrl('http://10.0.0.5/stream.mp3').ok, false);
  assert.equal(validateTargetUrl('http://192.168.1.1/radio').ok, false);
  assert.equal(validateTargetUrl('http://[::1]:8000/stream').ok, false);
  assert.equal(validateTargetUrl('http://2130706433/stream').ok, false);
  assert.equal(validateTargetUrl('file:///etc/passwd').ok, false);
  assert.equal(validateTargetUrl('http://example.com:22/ssh').ok, false);

  assert.equal(validateTargetUrl('https://stream.example.org:8443/live.mp3').ok, true);

  const env = { ALLOWED_ORIGINS: 'https://signal-radio.pages.dev,http://localhost:5173' };
  assert.equal(isOriginAllowed('https://signal-radio.pages.dev', env), true);
  assert.equal(isOriginAllowed('https://evil.example.com', env), false);
});

test('Worker ICY single-block reader extracts StreamTitle and stops immediately', async () => {
  const metaint = 16;
  const metaStr = "StreamTitle='Queen - Tie Your Mother Down';StreamUrl='';";
  const metaBytes = new TextEncoder().encode(metaStr);
  const blocks = Math.ceil(metaBytes.length / 16);
  const paddedLen = blocks * 16;

  const payload = new Uint8Array(metaint + 1 + paddedLen + 64);
  payload.fill(0xaa, 0, metaint);
  payload[metaint] = blocks;
  payload.set(metaBytes, metaint + 1);
  payload.fill(0xbb, metaint + 1 + paddedLen);

  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(payload.subarray(0, 10));
      controller.enqueue(payload.subarray(10, 22));
      controller.enqueue(payload.subarray(22));
    },
    cancel() {
      cancelled = true;
    },
  });

  const raw = await readOneIcyBlock(stream, metaint);
  const parsed = parseIcyMetadataString(raw);
  assert.equal(parsed.rawTitle, 'Queen - Tie Your Mother Down');
  assert.equal(cancelled, true);

  const latin1Bytes = new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x00, 0x00]);
  assert.equal(decodeIcyBytes(latin1Bytes), 'Café');
});

test('Worker favicon extractor prioritizes apple-touch-icon over og:image', () => {
  const html = `
    <html><head>
      <meta property="og:image" content="https://radio.example.org/og.jpg" />
      <link rel="apple-touch-icon" sizes="180x180" href="/apple-icon.png" />
    </head></html>
  `;
  const found = extractBestIconFromHtml(html, 'https://radio.example.org/live');
  assert.equal(found.kind, 'apple-touch-icon');
  assert.equal(found.iconUrl, 'https://radio.example.org/apple-icon.png');
});

test('Regression: KIIS LA slogan, Spot Block End, Topdog advert, and iHeart structured track', () => {
  // Slogan pair should NEVER be classified as a song
  const slogan = classifyBroadcast({
    raw: "LA's #1 Hit Music Station - 102.7 KIIS FM",
    stationName: '102.7 KIIS FM LOS ANGELES',
    stationTags: ['hits', 'pop'],
  });
  assert.equal(slogan.kind, 'live');

  // Spot Block End with length="00:00:00" -> AD BREAK, never raw attributes!
  const spotBlock = classifyBroadcast({
    raw: '- text="Spot Block End" amgTrackId="9876543" length="00:00:00"',
    stationName: '102.7 KIIS FM Los Angeles',
    icyName: '102.7 KIIS-FM Los Angeles',
    stationTags: ['hits', 'pop', 'top 40'],
  });
  assert.equal(spotBlock.kind, 'ad');

  // Corporate duplicate advert (Topdog Technologies, Inc - Topdog Technologies, Inc) -> AD BREAK
  const topdog = classifyBroadcast({
    raw: 'Topdog Technologies, Inc - Topdog Technologies, Inc',
    stationName: '102.7 KIIS FM Los Angeles',
    stationTags: ['hits', 'pop'],
  });
  assert.equal(topdog.kind, 'ad');

  // Structured iHeart music track with song_spot="M" and direct artwork
  const track = classifyBroadcast({
    raw: 'title="Give Me Everything" artist="PITBULL / NE-YO",url="song_spot="M" MediaBaseId="0" amgArtworkURL="http://assets.iheart.com/images/test.jpg"',
    stationName: '102.7 KIIS FM LOS ANGELES',
    stationTags: ['hits', 'pop'],
  });
  assert.equal(track.kind, 'song');
  assert.equal(track.artist, 'PITBULL / NE-YO');
  assert.equal(track.title, 'Give Me Everything');
  assert.equal(track.structured.amgArtworkUrl, 'https://assets.iheart.com/images/test.jpg');
});

test('Regression: NTS show with (R) repeat tag and KIIS Dance minimix with [NG LQ] stripped', () => {
  const nts = classifyBroadcast({
    raw: 'NTS 1 - Mobbs (R)',
    stationName: 'NTS RADIO 1',
    stationTags: ['community radio', 'dj sets'],
  });
  assert.equal(nts.kind, 'show');
  assert.equal(nts.title, 'Mobbs');
  assert.equal(nts.isRepeat, true);

  const mix = classifyBroadcast({
    raw: 'Various Artists - KIIS MINIMIX [DJ TRIPLE XL MINIMIX 166] [NG LQ]',
    stationName: 'KIIS Dance Australia (AAC+)',
    icyName: 'ARN_Dance',
    stationTags: ['dance', 'non-stop music'],
  });
  assert.equal(mix.kind, 'show');
  assert.ok(!mix.title.includes('[NG LQ]'), `Expected [NG LQ] to be stripped, got: ${mix.title}`);
});

test('Regression: Multi-artist Bollywood splitting, title decoration cleanup, Devanagari, and initials', () => {
  const artists = splitArtists('Shashwat Sachdev, Jasmine Sandlas  and  Satinder Sartaaj');
  assert.deepEqual(artists, ['shashwat sachdev', 'jasmine sandlas', 'satinder sartaaj']);

  assert.equal(stripTitleDecorations('KYA KAMAAL HAI (FROM MAIN VAAPAS AAUNGA)'), 'KYA KAMAAL HAI');
  assert.equal(hasNonLatinScript('क़व्वाली की महफ़िल'), true);
  assert.equal(hasNonLatinScript('HUE HAI TUM PE AASHIQ HUM'), false);

  const initials = getStationInitials('Hits Of Mohammed Rafi');
  assert.equal(initials.length, 2);
  assert.equal(initials, initials.toUpperCase());
});

test('Regression: Music stations with empty/URL ICY stay neutral LIVE; talk stations stay TALK', () => {
  const kampala = classifyBroadcast({
    raw: '',
    stationName: 'KIIS 100.9 - KAMPALA - 100.9 FM (MP3)',
    stationTags: ['hot hits'],
  });
  assert.equal(kampala.kind, 'live');

  const walm = classifyBroadcast({
    raw: 'WALMRadio.com',
    stationName: 'CLASSIC VINYL HD',
    stationTags: ['1930', '1940', '1950', '1960'],
  });
  assert.equal(walm.kind, 'live');

  const news = classifyBroadcast({
    raw: '',
    stationName: 'BBC World Service',
    stationTags: ['news', 'talk'],
  });
  assert.equal(news.kind, 'talk');

  assert.equal(
    classifyBroadcast({ raw: 'Queen - Radio Ga Ga', stationName: 'Classic Rock', artworkStatus: 'skipped' }).kind,
    'song',
  );
  assert.equal(
    classifyBroadcast({ raw: 'Oasis - Live Forever', stationName: 'Indie FM', artworkStatus: 'error' }).kind,
    'song',
  );
});

test('Text cleaning, mojibake, display name shortening, and per-station override', () => {
  assert.equal(fixMojibake('BeyoncÃ©'), 'Beyoncé');
  assert.equal(decodeHtmlEntities('Rock &amp; Roll &#8211; Live'), 'Rock & Roll – Live');
  assert.equal(cleanRawStreamTitle('"Queen - Killer Queen | 102.7 KIIS FM"', '102.7 KIIS FM'), 'Queen - Killer Queen');

  const parsed = parseTrackString('David Bowie - Heroes - 1977 Remaster');
  assert.equal(parsed.artist, 'David Bowie');
  assert.equal(parsed.title, 'Heroes');

  assert.equal(formatDisplayStationName('- DJ & CLUB CHARTS (MP3 192k)'), 'DJ & CLUB CHARTS');
  assert.equal(formatDisplayStationName('KIIS 100.9 - KAMPALA - 100.9 FM (MP3)'), 'KIIS 100.9 - KAMPALA');

  const forced = classifyBroadcast({ raw: 'WALMRadio.com', stationName: 'Classic Vinyl', override: 'ad' });
  assert.equal(forced.kind, 'ad');
  assert.equal(forced.reason, 'user-override:ad');
});

test('Radio Browser deduper drops dead stations and keeps best duplicate', () => {
  const raw = [
    { stationuuid: '1', name: 'FIP', url_resolved: 'https://icecast.radiofrance.fr/fip-hifi.aac', lastcheckok: 1, clickcount: 100, bitrate: 128, countrycode: 'FR' },
    { stationuuid: '2', name: 'FIP', url_resolved: 'https://icecast.radiofrance.fr/fip-hifi.aac/', lastcheckok: 1, clickcount: 500, bitrate: 192, countrycode: 'FR' },
    { stationuuid: '3', name: 'Dead Station', url_resolved: 'https://dead.example/stream', lastcheckok: 0, clickcount: 999, bitrate: 320, countrycode: 'US' },
  ];
  const deduped = filterAndDedupeStations(raw);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].stationuuid, '2');
});

test('Color sampler clamps accent ink luminance and rejects grey samples', () => {
  assert.equal(clampInkColor(128, 128, 128), null);
  assert.match(pickCuratedInk('Queen - Killer Queen'), /^#[0-9A-F]{6}$/);

  const clamped = clampInkColor(255, 255, 40);
  assert.ok(clamped);
  const [r, g, b] = hexToRgb(clamped);
  const lum = relativeLuminance(r, g, b);
  assert.ok(lum >= 0.14 && lum <= 0.62, `Luminance ${lum} out of safe range`);
});

test('Regression: Energy Zürich Unicode modifier-minus (U+02D7) and mixed pop+news tags', () => {
  const res = classifyBroadcast({
    raw: 'Jason Derulo \u02D7 Breathing',
    stationName: 'Energy Zürich (NRJ)',
    icyName: '/energyzuerich-high',
    stationTags: ['mainstream', 'news', 'pop', 'swiss'],
  });
  assert.equal(res.kind, 'song');
  assert.equal(res.artist, 'Jason Derulo');
  assert.equal(res.title, 'Breathing');
});

test('Worker AI classifier JSON parser and provider status check', () => {
  const clean = parseAiJsonResponse('{"kind":"song","artist":"Mohammed Rafi","title":"Hue Hai Tum Pe Aashiq Hum","isRepeat":false,"artworkQuery":"Mohammed Rafi Hue Hai Tum Pe Aashiq Hum"}');
  assert.equal(clean.kind, 'song');
  assert.equal(clean.artist, 'Mohammed Rafi');

  const fenced = parseAiJsonResponse('```json\n{"kind":"ad","artist":"","title":"","isRepeat":false,"artworkQuery":""}\n```');
  assert.equal(fenced.kind, 'ad');

  assert.equal(parseAiJsonResponse('{"kind":"invalid"}'), null);

  const st = getAiStatus({ AI: { run: async () => ({}) }, GEMINI_API_KEY: 'AIzaSyDummyKey123456' });
  assert.equal(st.cloudflare.configured, true);
  assert.equal(st.gemini.configured, true);
  assert.equal(st.available, true);
});

test('Regression: KIIS FM live song_spot="M", talk-keyword song rescue, and single-token station identity', () => {
  // Real live KIIS FM ICY payload
  const liveTrack = classifyBroadcast({
    raw: 'Rihanna - text="Where Have You Been?" song_spot="M" MediaBaseId="1838510" amgArtworkURL="https://i.iheart.com/v3/catalog/track/15916615?ops=fit(200,200),format(%22jpeg%22)" length="00:04:02"',
    stationName: '102.7 KIIS FM Los Angeles',
    icyName: '102.7 KIIS-FM Los Angeles',
    stationTags: ['hits', 'pop', 'top 40'],
  });
  assert.equal(liveTrack.kind, 'song');
  assert.equal(liveTrack.artist, 'Rihanna');
  assert.equal(liveTrack.title, 'Where Have You Been?');
  assert.equal(liveTrack.structured.songSpot, 'M');

  // song_spot="M" with missing length="00:00:00" and talk keyword in title must remain a song
  const kwSong = classifyBroadcast({
    raw: 'The Neighbourhood - text="Sweater Weather" song_spot="M" length="00:00:00"',
    stationName: '102.7 KIIS FM Los Angeles',
    stationTags: ['hits', 'pop'],
  });
  assert.equal(kwSong.kind, 'song');
  assert.equal(kwSong.title, 'Sweater Weather');

  // Single common word matching one token of a multi-word station name must not be treated as station ID
  const singleWord = classifyBroadcast({
    raw: 'Gold',
    stationName: 'Gold FM Classic Hits',
    stationTags: ['oldies', 'pop'],
    artworkStatus: 'found',
  });
  assert.equal(singleWord.kind, 'song');
});

test('Regression: parseIcyMetadataString preserves inner apostrophe before ;StreamUrl=', () => {
  const parsed = parseIcyMetadataString("StreamTitle='Don't Stop Believin'';StreamUrl='';");
  assert.equal(parsed.rawTitle, "Don't Stop Believin'");
});

test('Regression: iHeart song_spot="F" with real artist + title + duration is a song, not an ad', () => {
  const track = classifyBroadcast({
    raw: 'title="Housewife",artist="TATE MCRAE",url="song_spot="F" MediaBaseId="0" amgArtworkURL="https://i.iheart.com/v3/catalog/track/440475016?ops=fit(200,200),format(%22jpeg%22)" length="00:03:28"',
    stationName: '102.7 KIIS FM Los Angeles',
    icyName: '102.7 KIIS-FM Los Angeles',
    stationTags: ['hits', 'hot adult contemporary', 'pop', 'top 40'],
  });
  assert.equal(track.kind, 'song');
  assert.equal(track.artist, 'TATE MCRAE');
  assert.equal(track.title, 'Housewife');
});

test('Golden fixture corpus: classifyBroadcast matches expected results', () => {
  const fixtures = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
  for (const fixture of fixtures) {
    const result = classifyBroadcast(fixture.input);
    assert.equal(result.kind, fixture.expectedKind, `[${fixture.name}] kind mismatch`);
    if (fixture.expectedArtist !== undefined) {
      assert.equal(result.artist, fixture.expectedArtist, `[${fixture.name}] artist mismatch`);
    }
    if (fixture.expectedTitle !== undefined) {
      assert.equal(result.title, fixture.expectedTitle, `[${fixture.name}] title mismatch`);
    }
  }
});

test('Regression: iHeart song_spot="T" with artist + title + duration stays talk without artwork', () => {
  const seg = classifyBroadcast({
    raw: 'title="Morning Update",artist="KIIS Host",url="song_spot="T" MediaBaseId="0" length="00:02:15"',
    stationName: '102.7 KIIS FM Los Angeles',
    stationTags: ['pop', 'hits'],
  });
  assert.equal(seg.kind, 'talk');
});

test('playlist.js parses custom URLs, M3U/PLS playlists, handles malformed % safely, and exports M3U', () => {
  assert.equal(parseCustomStreamUrl('javascript:alert(1)'), null);
  assert.equal(parseCustomStreamUrl('data:audio/mpeg;base64,AA'), null);
  const ok = parseCustomStreamUrl('https://stream.example.com/jazz.m3u8');
  assert.ok(ok);
  assert.equal(ok.hls, true);
  assert.equal(ok.codec, 'HLS');

  // Malformed percent-encoding in path must not throw URIError
  const malformed = parseCustomStreamUrl('https://stream.example.com/live%ZZ.mp3');
  assert.ok(malformed);
  assert.match(malformed.name, /stream\.example\.com/);

  const m3u = '\uFEFF#EXTM3U\n#EXTINF:-1,Lofi, Beats & Jazz\nhttps://a.example/stream.mp3\n#EXTINF:-1,Dup\nhttps://a.example/stream.mp3\n';
  const m3uParsed = parsePlaylistText(m3u);
  assert.equal(m3uParsed.length, 1);
  assert.equal(m3uParsed[0].name, 'Lofi, Beats & Jazz');

  const pls = '[playlist]\nFile1=https://b.example/radio.aac\nTitle1=Night Radio\nFile2=https://c.example/alt.mp3\nTitle2=Alt Radio\n';
  const plsParsed = parsePlaylistText(pls);
  assert.equal(plsParsed.length, 2);
  assert.equal(plsParsed[0].name, 'Night Radio');

  const exported = exportStationsToM3u(plsParsed);
  assert.match(exported, /^#EXTM3U\n#EXTINF:-1,Night Radio\nhttps:\/\/b\.example\/radio\.aac\n/);
});

test('edgeExtras.js validates UUIDs/hex, cleans structured ICY metadata, and safely escapes SVG', () => {
  assert.equal(UUID_RE.test('--------------------------------'), false);
  assert.equal(UUID_RE.test('960e57c5-0601-11e8-ae97-52543be04c81'), true);
  assert.equal(UUID_RE.test('960e57c5060111e8ae9752543be04c81'), true);
  assert.equal(sanitizeHex('#a1b2c3'), '#A1B2C3');
  assert.equal(sanitizeHex('red" onclick="x'), '#46ABA0');

  const iheart = parseEdgeBroadcastTitle(
    'title="Housewife",artist="TATE MCRAE",url="song_spot="F" MediaBaseId="0" length="00:03:28"',
  );
  assert.equal(iheart.trackArtist, 'TATE MCRAE');
  assert.equal(iheart.trackTitle, 'Housewife');
  assert.equal(iheart.displayText, 'TATE MCRAE — Housewife');

  const spot = parseEdgeBroadcastTitle('- text="Spot Block End" amgTrackId="9876543" length="00:00:00"');
  assert.equal(spot.displayText, '');

  const uDash = parseEdgeBroadcastTitle('Jason Derulo \u02D7 Breathing');
  assert.equal(uDash.trackArtist, 'Jason Derulo');
  assert.equal(uDash.trackTitle, 'Breathing');

  assert.equal(parseEdgeBroadcastTitle('WALMRadio.com').displayText, '');

  const badge = renderLiveBadgeSvg({
    stationName: 'A & B <Radio>',
    trackText: '🎵'.repeat(50),
    accentHex: 'invalid',
  });
  assert.match(badge, /A &amp; B &lt;Radio&gt;/);
  assert.doesNotMatch(badge, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);

  const og = renderLiveOgSvg({
    stationName: 'Test <FM>',
    trackTitle: 'Song "1"',
    trackArtist: 'Artist & Co',
    metaLine: 'US · MP3 · 128 KBPS',
  });
  assert.match(og, /TEST &lt;FM&gt;/);
  assert.match(og, /SONG &quot;1&quot;/);
});

test('Worker badge & OG endpoints return 400 instead of 500 on malformed percent-encoding and fake hyphen UUIDs', async () => {
  const prevCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match() { return undefined; },
      async put() {},
    },
  };
  try {
    const env = { ALLOWED_ORIGINS: 'http://127.0.0.1:5173' };
    const ctx = { waitUntil() {} };

    const badBadge = await worker.fetch(new Request('http://127.0.0.1:8787/api/badge/%E0%A4%A.svg'), env, ctx);
    assert.equal(badBadge.status, 400);

    const badOg = await worker.fetch(new Request('http://127.0.0.1:8787/og/station/%ZZ'), env, ctx);
    assert.equal(badOg.status, 400);

    const hyphenBadge = await worker.fetch(
      new Request('http://127.0.0.1:8787/api/badge/--------------------------------.svg'),
      env,
      ctx,
    );
    assert.equal(hyphenBadge.status, 400);
  } finally {
    globalThis.caches = prevCaches;
  }
});

test('pressingReceipt.js computes ISO week keys and 7-day ledger totals', () => {
  assert.match(getIsoWeekKey(new Date('2026-12-26T12:00:00Z')), /^2026-W\d{2}$/);
  const now = Date.now();
  const todayKey = new Date(now).toISOString().slice(0, 10);
  const receipt = computeWeeklyReceipt({
    songHistory: [
      { artist: 'A', title: 'Track 1', stationName: 'KEXP (MP3)', ts: now - 1000 },
      { artist: 'a', title: 'track 1', stationName: 'KEXP', ts: now - 2000 },
      { artist: 'B', title: 'Track 2', stationName: 'NTS', ts: now - 3000 },
      { artist: 'Old', title: 'Expired', stationName: 'Old FM', ts: now - 10 * 86_400_000 },
    ],
    stats: { [todayKey]: 90 },
    favourites: [{ stationuuid: '1' }, { stationuuid: '2' }],
  });
  assert.equal(receipt.tracksCount, 3);
  assert.equal(receipt.uniqueTracks, 2);
  assert.equal(receipt.totalMins, 90);
  assert.equal(receipt.totalHours, 1.5);
  assert.equal(receipt.savedCount, 2);
  assert.equal(receipt.topStations[0].name, 'KEXP');
  assert.equal(receipt.topStations[0].count, 2);
});

test('Now Playing poster omits sleeve catalog stamp and Listen-on modal omits Discogs', () => {
  const station = { stationuuid: '960e57c5-0601-11e8-ae97-52543be04c81', name: '102.7 KIIS FM', countrycode: 'US', codec: 'AAC', bitrate: 128, tags: ['pop'] };
  const posterHtml = renderNowPlayingPoster({
    player: { status: 'playing', station, volume: 0.8, muted: false },
    nowPlaying: { stationuuid: station.stationuuid, kind: 'song', artist: 'Ariana Grande', title: 'Hate That I Made You Love Me', artworkUrl: '' },
    stationThumb: '',
    isFavourite: false,
    offline: false,
  });
  assert.doesNotMatch(posterHtml, /poster-sleeve-stamp/);
  assert.doesNotMatch(posterHtml, /Republic Records/i);

  const modalHtml = renderListenModal({ query: 'Ariana Grande Hate That I Made You Love Me', label: 'Hate That I Made You Love Me' });
  assert.doesNotMatch(modalHtml, /discogs/i);
  assert.match(modalHtml, /open\.spotify\.com\/search\/.+\/tracks/);
  assert.match(modalHtml, /music\.youtube\.com\/search\?q=/);
  assert.match(modalHtml, /music\.apple\.com\/search\?term=/);
});

test('Regression: HTML entity decoding guards code points and preserves &quot; inside structured ICY metadata', () => {
  assert.equal(decodeHtmlEntities('Safe &#x110000; &#99999999;'), 'Safe &#x110000; &#99999999;');

  const tracked = classifyBroadcast({
    raw: 'title="Hello &quot;World&quot;",artist="Foo &amp; Bar",url="song_spot="M" length="00:03:00"',
    stationName: 'TEST FM',
    stationTags: ['pop'],
  });
  assert.equal(tracked.kind, 'song');
  assert.equal(tracked.artist, 'Foo & Bar');
  assert.equal(tracked.title, 'Hello "World"');

  const edgeQuoted = parseEdgeBroadcastTitle('title="Hello &quot;World&quot;",artist="Foo",url="song_spot="M" length="00:03:00"');
  assert.equal(edgeQuoted.trackArtist, 'Foo');
  assert.equal(edgeQuoted.trackTitle, 'Hello "World"');
  assert.equal(edgeQuoted.displayText, 'Foo — Hello "World"');

  const edgeTalk = parseEdgeBroadcastTitle('title="Morning Update",artist="KIIS Host",url="song_spot="T" MediaBaseId="0" length="00:02:15"');
  assert.equal(edgeTalk.displayText, '');

  const edgeFeatureAd = parseEdgeBroadcastTitle('title="Spot",artist="Ad Co",url="song_spot="F"');
  assert.equal(edgeFeatureAd.displayText, '');

  const edgeZeroLenFeature = parseEdgeBroadcastTitle('title="Spot",artist="Ad Co",url="song_spot="F" length="00:00:00"');
  assert.equal(edgeZeroLenFeature.displayText, '');

  const ogLong = renderLiveOgSvg({ stationName: 'TEST', trackTitle: 'W'.repeat(34), trackArtist: 'A' });
  assert.match(ogLong, /font-size="44"/);

  const badgeEmoji = renderLiveBadgeSvg({ stationName: 'A', trackText: '🎵'.repeat(20) });
  const widthMatch = badgeEmoji.match(/width="(\d+)"/);
  assert.ok(widthMatch && Number(widthMatch[1]) < 360, `Expected compact emoji badge width, got ${widthMatch?.[1]}`);
});

test('Regression: createLivePreviewProber clears cooldown when a probe is aborted', async () => {
  const prevFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (_url, opts = {}) =>
    new Promise((resolve, reject) => {
      calls += 1;
      if (calls === 1) {
        opts.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
        return;
      }
      resolve({
        ok: true,
        async json() {
          return { supported: true, rawTitle: 'Queen - Radio Ga Ga', stationHeaders: {} };
        },
      });
    });

  try {
    const tracks = [];
    const prober = createLivePreviewProber({
      getWorkerUrl: () => 'http://127.0.0.1:8787',
      isDataSaver: () => false,
      onTrack: (uuid, info) => tracks.push({ uuid, info }),
    });
    const station = { stationuuid: 'abc', name: 'Test', url_resolved: 'https://stream.example/live.mp3', tags: ['rock'] };
    const first = prober.probeStations([station]);
    await Promise.resolve();
    prober.cancel();
    await first;

    await prober.probeStations([station]);
    assert.equal(calls, 2);
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].info.title, 'Radio Ga Ga');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('Regression: Flag button only renders when actively displaying non-song metadata for the current station', () => {
  const station = { stationuuid: 'st-1', name: 'KEXP', countrycode: 'US', codec: 'MP3', bitrate: 128, tags: ['indie'] };
  const nonSong = { stationuuid: 'st-1', kind: 'talk', title: 'Morning Show', artist: 'DJ' };

  const render = (overrides) =>
    renderNowPlayingPoster({
      player: { status: 'playing', station, volume: 0.8, muted: false },
      nowPlaying: nonSong,
      stationThumb: '',
      isFavourite: false,
      offline: false,
      ...overrides,
    });

  // Hidden in non-active / error / disconnected states
  assert.doesNotMatch(render({ offline: true }), /btn-flag-meta/);
  assert.doesNotMatch(render({ player: { status: 'playing', station: null, volume: 0.8, muted: false } }), /btn-flag-meta/);
  assert.doesNotMatch(render({ player: { status: 'dead-air', station, volume: 0.8, muted: false } }), /btn-flag-meta/);
  assert.doesNotMatch(render({ player: { status: 'connecting', station, volume: 0.8, muted: false } }), /btn-flag-meta/);
  assert.doesNotMatch(render({ player: { status: 'buffering', station, volume: 0.8, muted: false } }), /btn-flag-meta/);
  assert.doesNotMatch(render({ nowPlaying: { stationuuid: 'st-1', kind: 'no-meta', reason: 'worker-unreachable' } }), /btn-flag-meta/);
  assert.doesNotMatch(render({ nowPlaying: { stationuuid: 'st-1', kind: 'talk', reason: 'worker-unreachable', title: 'X' } }), /btn-flag-meta/);
  assert.doesNotMatch(render({ nowPlaying: { stationuuid: 'st-1', kind: 'live', reason: 'worker-unreachable', title: '' } }), /btn-flag-meta/);
  assert.doesNotMatch(render({ nowPlaying: { stationuuid: 'other', kind: 'talk', title: 'Other' } }), /btn-flag-meta/);
  assert.doesNotMatch(render({ nowPlaying: null }), /btn-flag-meta/);
  assert.doesNotMatch(render({ nowPlaying: { stationuuid: 'st-1', kind: 'song', title: 'Track', artist: 'Artist' } }), /btn-flag-meta/);

  // Paused non-song metadata shows Paused badge instead of claiming On air
  const pausedTalk = render({ player: { status: 'paused', station, volume: 0.8, muted: false }, nowPlaying: nonSong });
  assert.match(pausedTalk, /class="poster-badge ">Paused<\/span>/);
  assert.match(pausedTalk, /btn-flag-meta/);

  // Shown for active non-song metadata states on the current station
  for (const kind of ['show', 'ad', 'talk', 'live']) {
    assert.match(render({ nowPlaying: { stationuuid: 'st-1', kind, title: 'Segment', artist: 'Host' } }), /btn-flag-meta/, `Expected Flag button for kind=${kind}`);
  }
  assert.match(render({ nowPlaying: { stationuuid: 'st-1', kind: 'none', reason: 'empty' } }), /btn-flag-meta/);
});

test('Regression: exportCollectorPosterPng omits releaseInfo label/catalog/year annotation block', async () => {
  const prevDoc = globalThis.document;
  const drawnTexts = [];
  const makeCtx = () => ({
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    arc() {},
    fill() {},
    save() {},
    restore() {},
    createPattern() { return {}; },
    measureText(str) { return { width: String(str || '').length * 10 }; },
    fillText(str) { drawnTexts.push(String(str)); },
  });
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      return {
        width: 0,
        height: 0,
        getContext() { return makeCtx(); },
        toDataURL() { return 'data:image/png;base64,stub'; },
      };
    },
  };

  try {
    const out = await exportCollectorPosterPng({
      format: 'story',
      headline: 'Hate That I Made You Love Me',
      subline: 'Ariana Grande',
      stationName: '102.7 KIIS FM',
      metaLine: 'US / AAC / 128 kbps',
      accentHex: '#46aba0',
      releaseInfo: {
        found: true,
        label: 'Republic Records',
        catalogNumber: 'CAT-999',
        year: '2026',
        country: 'US',
      },
    });
    assert.equal(out, 'data:image/png;base64,stub');
    const joined = drawnTexts.join(' | ');
    assert.doesNotMatch(joined, /REPUBLIC RECORDS/i);
    assert.doesNotMatch(joined, /CAT-999/i);
    assert.match(joined, /HATE THAT I MADE YOU LOVE ME/);
    assert.match(joined, /Ariana Grande/);

    // Ultra-long headlines overflowing maxLines must end with ellipsis instead of silently dropping words
    drawnTexts.length = 0;
    await exportCollectorPosterPng({
      format: 'desktop',
      headline: Array.from({ length: 100 }, (_, i) => `WORD${i}`).join(' '),
      subline: 'Artist',
      stationName: 'FM',
      metaLine: 'MP3',
      accentHex: '#46aba0',
    });
    assert.ok(drawnTexts.some((t) => t.endsWith('…')), `Expected ellipsis on truncated poster headline, got: ${drawnTexts.join(' | ')}`);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Gemini Decisions API parser enforces calibrated anti-leak confidence gates', () => {
  assert.equal(typeof DEFAULT_DECISIONS_MODEL, 'string');
  assert.ok(DEFAULT_DECISIONS_MODEL.length > 0);

  // Confident song passes through
  const confidentSong = parseDecisionResponse(
    {
      answers: {
        kind: { choice: 'song', confidence: 0.94, probabilities: { song: 0.94, live: 0.06 } },
        is_repeat: { noul: 0.1 },
        is_garbage_or_setting: { noul: 0.05 },
      },
    },
    DEFAULT_DECISIONS_MODEL,
  );
  assert.equal(confidentSong.kind, 'song');
  assert.equal(confidentSong.confidence, 0.94);
  assert.equal(confidentSong.isGarbage, false);
  assert.equal(confidentSong.isRepeat, false);
  assert.equal(confidentSong.provider, 'gemini-decisions');
  assert.equal(confidentSong.model, DEFAULT_DECISIONS_MODEL);

  // is_garbage_or_setting >= 0.65 forces live + isGarbage: true
  const garbage = parseDecisionResponse(
    {
      answers: {
        kind: { choice: 'song', confidence: 0.91, probabilities: { song: 0.91, live: 0.09 } },
        is_repeat: { noul: 0.0 },
        is_garbage_or_setting: { noul: 0.65 },
      },
    },
    DEFAULT_DECISIONS_MODEL,
  );
  assert.equal(garbage.kind, 'live');
  assert.equal(garbage.isGarbage, true);

  // Low-confidence ad (0.55 < 0.70) downgrades to live
  const unsureAd = parseDecisionResponse(
    {
      answers: {
        kind: { choice: 'ad', confidence: 0.55, probabilities: { ad: 0.55, live: 0.45 } },
        is_repeat: { noul: 0.0 },
        is_garbage_or_setting: { noul: 0.0 },
      },
    },
    DEFAULT_DECISIONS_MODEL,
  );
  assert.equal(unsureAd.kind, 'live');
  assert.equal(unsureAd.confidence, 0.55);

  // Low-confidence song (0.45 < 0.60) downgrades to live
  const unsureSong = parseDecisionResponse(
    {
      answers: {
        kind: { choice: 'song', confidence: 0.45, probabilities: { song: 0.45, live: 0.55 } },
        is_repeat: { noul: 0.0 },
        is_garbage_or_setting: { noul: 0.0 },
      },
    },
    DEFAULT_DECISIONS_MODEL,
  );
  assert.equal(unsureSong.kind, 'live');
  assert.equal(unsureSong.confidence, 0.45);

  // is_repeat >= 0.7 sets isRepeat: true
  const repeatShow = parseDecisionResponse(
    {
      answers: {
        kind: { choice: 'show', confidence: 0.88, probabilities: { show: 0.88, live: 0.12 } },
        is_repeat: { noul: 0.7 },
        is_garbage_or_setting: { noul: 0.0 },
      },
    },
    DEFAULT_DECISIONS_MODEL,
  );
  assert.equal(repeatShow.kind, 'show');
  assert.equal(repeatShow.isRepeat, true);

  // Invalid choice returns null
  assert.equal(
    parseDecisionResponse(
      { answers: { kind: { choice: 'podcast', confidence: 0.9, probabilities: {} } } },
      DEFAULT_DECISIONS_MODEL,
    ),
    null,
  );
  assert.equal(parseDecisionResponse({}, DEFAULT_DECISIONS_MODEL), null);
});

test('looksLikeUnhandledMetadata catches encoder/config/URL/UUID/path/placeholder strings and spares real songs', () => {
  const badSamples = [
    'AAC|48000|stereo',
    'stream_status=offline;retry=5',
    'AutoDJ',
    'NO METADATA',
    'C:\\Music\\track01.mp3',
    '550e8400-e29b-41d4-a716-446655440000',
    '<?xml version="1.0"?><track/>',
    '192.168.1.10:8000/stream.aac',
  ];
  for (const sample of badSamples) {
    assert.equal(looksLikeUnhandledMetadata(sample), true, `Expected unhandled metadata guard to catch: ${sample}`);
  }

  const realSongs = ['Blinding Lights', 'Housewife', '1999', 'Sweater Weather'];
  for (const title of realSongs) {
    assert.equal(looksLikeUnhandledMetadata(title), false, `Expected real song title to pass: ${title}`);
  }
});

test('Scrobbler isEligibleSong enforces confirmed song, non-garbage, non-empty artist, and metadata guards', () => {
  assert.equal(
    isEligibleSong({ kind: 'song', artist: 'Queen', title: 'Radio Ga Ga', isGarbage: false }),
    true,
  );

  for (const kind of ['ad', 'talk', 'show', 'live']) {
    assert.equal(
      isEligibleSong({ kind, artist: 'Queen', title: 'Radio Ga Ga', isGarbage: false }),
      false,
      `Expected kind=${kind} to be ineligible`,
    );
  }

  assert.equal(
    isEligibleSong({ kind: 'song', artist: 'Queen', title: 'Radio Ga Ga', isGarbage: true }),
    false,
  );
  assert.equal(
    isEligibleSong({ kind: 'song', artist: '   ', title: 'Radio Ga Ga', isGarbage: false }),
    false,
  );
  assert.equal(
    isEligibleSong({ kind: 'song', artist: 'Queen', title: 'AutoDJ', isGarbage: false }),
    false,
  );
  assert.equal(
    isEligibleSong({ kind: 'song', artist: 'Queen', title: 'AAC|48000|stereo', isGarbage: false }),
    false,
  );
});

test('Scrobbler enforces 30s early-change minimum and 45s playback threshold', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevFetch = globalThis.fetch;
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem(k) { return store.has(k) ? store.get(k) : null; },
      setItem(k, v) { store.set(k, String(v)); },
      removeItem(k) { store.delete(k); },
    },
  });
  const scrobbledBatches = [];
  const listenTypes = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).endsWith('/api/listenbrainz/submit')) {
      const payload = JSON.parse(opts.body);
      listenTypes.push(payload.listenType);
      if (payload.listenType === 'single') {
        scrobbledBatches.push(payload.payload);
        return { ok: true, status: 200, async json() { return { ok: true, accepted: payload.payload.length }; } };
      }
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    }
    return { ok: true, status: 200, async json() { return { ok: true }; } };
  };
  const drainMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  try {
    const controller = createScrobbleController({
      getWorkerUrl: () => 'http://127.0.0.1:8787',
      getAuth: () => ({ enabled: true, token: 'lb-token-123' }),
    });

    // Under 30s before track change -> not scrobbled
    controller.onMetadata(
      { stationuuid: 'st1', kind: 'song', artist: 'Artist A', title: 'Short Play', artworkStatus: 'found' },
      'playing',
    );
    t.mock.timers.tick(29_000);
    controller.onMetadata(
      { stationuuid: 'st1', kind: 'song', artist: 'Artist B', title: 'Early Change Track', artworkStatus: 'found' },
      'playing',
    );
    await drainMicrotasks();
    assert.equal(scrobbledBatches.length, 0);
    assert.ok(listenTypes.includes('playing_now'));

    // 31s (>= 30s) before track change -> scrobbled on change
    t.mock.timers.tick(31_000);
    controller.onMetadata(
      { stationuuid: 'st1', kind: 'song', artist: 'Artist C', title: 'Full 45s Track', artworkStatus: 'found' },
      'playing',
    );
    await drainMicrotasks();
    assert.equal(scrobbledBatches.length, 1);
    assert.equal(scrobbledBatches[0][0].track_metadata.track_name, 'Early Change Track');
    assert.equal(store.get('signal_listenbrainz_queue_v1'), '[]');

    // 45s continuous playback -> auto-scrobbles via timer without track change
    t.mock.timers.tick(45_000);
    await drainMicrotasks();
    assert.equal(scrobbledBatches.length, 2);
    assert.equal(scrobbledBatches[1][0].track_metadata.track_name, 'Full 45s Track');
    assert.ok(listenTypes.includes('single'));

    controller.stop();
  } finally {
    t.mock.timers.reset();
    if (prevStorageDesc) {
      Object.defineProperty(globalThis, 'localStorage', prevStorageDesc);
    } else {
      delete globalThis.localStorage;
    }
    globalThis.fetch = prevFetch;
  }
});

test('Direct Listen-on deep links verify strict confidence, sanitize URLs, and fall back safely to search', () => {
  // High-confidence exact & decoration-stripped matches
  assert.equal(
    isHighConfidenceTrackMatch({
      expectedArtist: 'Daft Punk feat. Pharrell Williams',
      expectedTitle: 'Get Lucky (Radio Edit)',
      matchedArtist: 'Daft Punk',
      matchedTitle: 'Get Lucky',
    }),
    true,
  );

  // Reject uncertain matches (empty artist, different song, different artist)
  assert.equal(
    isHighConfidenceTrackMatch({
      expectedArtist: '',
      expectedTitle: 'Get Lucky',
      matchedArtist: 'Daft Punk',
      matchedTitle: 'Get Lucky',
    }),
    false,
  );
  assert.equal(
    isHighConfidenceTrackMatch({
      expectedArtist: 'Daft Punk',
      expectedTitle: 'Get Lucky',
      matchedArtist: 'Daft Punk',
      matchedTitle: 'Get Lucky Tonight',
    }),
    false,
  );
  assert.equal(
    isHighConfidenceTrackMatch({
      expectedArtist: 'Bollywood Movie',
      expectedTitle: 'Kesariya',
      matchedArtist: 'Arijit Singh',
      matchedTitle: 'Kesariya',
    }),
    false,
  );

  // URL sanitization per platform
  assert.equal(
    sanitizeDeepLinkUrl('https://itunes.apple.com/us/album/get-lucky/617154241?i=617154366&uo=4', 'appleMusic'),
    'https://music.apple.com/us/album/get-lucky/617154241?i=617154366&uo=4',
  );
  assert.equal(
    sanitizeDeepLinkUrl('https://music.apple.com/us/album/random-access-memories/617154241', 'appleMusic'),
    '',
  );
  assert.equal(
    sanitizeDeepLinkUrl('https://open.spotify.com/track/69kOkLUCkxIZYexIgSG8rq?si=abc', 'spotify'),
    'https://open.spotify.com/track/69kOkLUCkxIZYexIgSG8rq',
  );
  assert.equal(
    sanitizeDeepLinkUrl('https://open.spotify.com/artist/4tZwfgrHOc3mvqYlEYSvVi', 'spotify'),
    '',
  );
  assert.equal(
    sanitizeDeepLinkUrl('https://www.youtube.com/watch?v=5NV6Rdv1a3I&list=RD', 'youtubeMusic'),
    'https://music.youtube.com/watch?v=5NV6Rdv1a3I',
  );
  assert.equal(sanitizeDeepLinkUrl('https://evil.example/track/123', 'spotify'), '');

  // Worker YouTube Music candidate extraction & strict matching
  const ytmPayload = {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: [
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: '4D7u5KF7SP8' },
                              flexColumns: [
                                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Get Lucky (feat. Pharrell Williams)' }] } } },
                                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Daft Punk • Random Access Memories • 6:10' }] } } },
                              ],
                            },
                          },
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'bad' },
                              flexColumns: [
                                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Invalid ID' }] } } },
                                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Daft Punk' }] } } },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  const ytmCandidates = extractYoutubeMusicCandidates(ytmPayload);
  assert.equal(ytmCandidates.length, 1);
  assert.equal(ytmCandidates[0].videoId, '4D7u5KF7SP8');
  assert.equal(isStrictTrackMatch('Daft Punk', 'Get Lucky', ytmCandidates[0].artist, ytmCandidates[0].title), true);
  assert.equal(isStrictTrackMatch('Wrong Artist', 'Get Lucky', ytmCandidates[0].artist, ytmCandidates[0].title), false);

  // buildListenLinks + renderListenModal implicit direct vs search fallback (no Discogs, no literal "Direct" label)
  const directLinks = buildListenLinks({
    query: 'Daft Punk Get Lucky',
    label: 'Get Lucky',
    links: {
      youtubeMusic: 'https://music.youtube.com/watch?v=4D7u5KF7SP8',
      appleMusic: 'https://music.apple.com/us/song/get-lucky/617154366',
    },
  });
  assert.equal(directLinks.spotify.direct, false);
  assert.match(directLinks.spotify.url, /^https:\/\/open\.spotify\.com\/search\/.+\/tracks$/);
  assert.equal(directLinks.youtubeMusic.direct, true);
  assert.equal(directLinks.youtubeMusic.url, 'https://music.youtube.com/watch?v=4D7u5KF7SP8');
  assert.equal(directLinks.appleMusic.direct, true);
  assert.equal(directLinks.appleMusic.url, 'https://music.apple.com/us/song/get-lucky/617154366');
  assert.equal('discogs' in directLinks, false);

  const modalHtml = renderListenModal({
    query: 'Daft Punk Get Lucky',
    label: 'Get Lucky',
    links: {
      youtubeMusic: 'https://music.youtube.com/watch?v=4D7u5KF7SP8',
      appleMusic: 'https://music.apple.com/us/song/get-lucky/617154366',
    },
  });
  assert.doesNotMatch(modalHtml, /modal-service-tag|>Direct</i);
  assert.doesNotMatch(modalHtml, /discogs/i);
  assert.match(modalHtml, /https:\/\/music\.youtube\.com\/watch\?v=4D7u5KF7SP8/);
  assert.match(modalHtml, /https:\/\/music\.apple\.com\/us\/song\/get-lucky\/617154366/);
  assert.match(modalHtml, /https:\/\/open\.spotify\.com\/search\/Daft%20Punk%20Get%20Lucky\/tracks/);
});

test('Worker /api/track-links resolves verified YTM track, rejects missing params, removes /api/release, and blocks SSRF 302 hops', async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(null, {
      status: 302,
      headers: { Location: 'http://127.0.0.1:8080/internal-admin' },
    });

  try {
    const hopRes = await fetchWithValidatedRedirects('https://public-radio.example.org/stream');
    assert.equal(hopRes.ok, false);
    assert.equal(hopRes.status, 400);
    assert.match(hopRes.error, /Blocked redirect/i);
  } finally {
    globalThis.fetch = prevFetch;
  }

  const prevCaches = globalThis.caches;
  globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };
  try {
    const badRes = await worker.fetch(
      new Request('https://worker.example.com/api/track-links?artist=Queen', {
        headers: { Origin: 'http://127.0.0.1:5173' },
      }),
      { ALLOWED_ORIGINS: 'http://127.0.0.1:5173' },
      { waitUntil() {} },
    );
    assert.equal(badRes.status, 400);

    const removedReleaseRes = await worker.fetch(
      new Request('https://worker.example.com/api/release?artist=Queen&title=Heroes', {
        headers: { Origin: 'http://127.0.0.1:5173' },
      }),
      { ALLOWED_ORIGINS: 'http://127.0.0.1:5173' },
      { waitUntil() {} },
    );
    assert.equal(removedReleaseRes.status, 404);

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          contents: {
            tabbedSearchResultsRenderer: {
              tabs: [
                {
                  tabRenderer: {
                    content: {
                      sectionListRenderer: {
                        contents: [
                          {
                            musicShelfRenderer: {
                              contents: [
                                {
                                  musicResponsiveListItemRenderer: {
                                    playlistItemData: { videoId: 'J7p4bzqLvCw' },
                                    flexColumns: [
                                      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Blinding Lights' }] } } },
                                      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'The Weeknd • After Hours • 3:22' }] } } },
                                    ],
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const found = await lookupYoutubeMusicTrack('The Weeknd', 'Blinding Lights');
    assert.equal(found.found, true);
    assert.equal(found.links.youtubeMusic, 'https://music.youtube.com/watch?v=J7p4bzqLvCw');
  } finally {
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
  }
});

test('Scrobbler stop({ finalize: false }), connecting->playing re-arm, and HTTP 400 queue eviction', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevFetch = globalThis.fetch;
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem(k) { return store.has(k) ? store.get(k) : null; },
      setItem(k, v) { store.set(k, String(v)); },
      removeItem(k) { store.delete(k); },
    },
  });

  let nextStatus = 200;
  const submitted = [];
  globalThis.fetch = async (_url, opts = {}) => {
    const payload = JSON.parse(opts.body);
    if (payload.listenType !== 'playing_now') {
      submitted.push(payload);
    }
    return {
      ok: nextStatus >= 200 && nextStatus < 300,
      status: nextStatus,
      async json() {
        return nextStatus === 200 ? { ok: true } : { ok: false, error: 'Bad request' };
      },
    };
  };
  const drainMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  try {
    const controller = createScrobbleController({
      getWorkerUrl: () => 'http://127.0.0.1:8787',
      getAuth: () => ({ enabled: true, token: 'lb-token-xyz' }),
    });

    // 1. Track starts during 'connecting', later receives same-track metadata in 'playing' -> arms 45s timer
    controller.onMetadata(
      { stationuuid: 'st1', kind: 'song', artist: 'Queen', title: 'Don\'t Stop Me Now', artworkStatus: 'found' },
      'connecting',
    );
    t.mock.timers.tick(50_000);
    await drainMicrotasks();
    assert.equal(submitted.length, 0);

    controller.onMetadata(
      { stationuuid: 'st1', kind: 'song', artist: 'Queen', title: 'Don\'t Stop Me Now', artworkStatus: 'found' },
      'playing',
    );
    t.mock.timers.tick(45_000);
    await drainMicrotasks();
    assert.equal(submitted.length, 1);

    // 2. stop({ finalize: false }) discards >=30s track without scrobbling (used on Disconnect / Toggle Off)
    controller.onMetadata(
      { stationuuid: 'st1', kind: 'song', artist: 'Queen', title: 'Another One Bites the Dust', artworkStatus: 'found' },
      'playing',
    );
    t.mock.timers.tick(35_000);
    controller.stop({ finalize: false });
    await drainMicrotasks();
    assert.equal(submitted.length, 1);
    assert.equal(controller.getQueueLength(), 0);

    // 3. Permanent HTTP 400 drops rejected batch instead of wedging localStorage queue forever
    nextStatus = 400;
    controller.onMetadata(
      { stationuuid: 'st1', kind: 'song', artist: 'Bad Artist', title: 'Malformed Track', artworkStatus: 'found' },
      'playing',
    );
    t.mock.timers.tick(45_000);
    await drainMicrotasks();
    assert.equal(submitted.length, 2);
    assert.equal(controller.getQueueLength(), 0);
  } finally {
    t.mock.timers.reset();
    if (prevStorageDesc) {
      Object.defineProperty(globalThis, 'localStorage', prevStorageDesc);
    } else {
      delete globalThis.localStorage;
    }
    globalThis.fetch = prevFetch;
  }
});

test('Regression: Tools Diagnostics drawer wraps status list and actions inside .tools-diag-body', () => {
  const html = renderSettingsView({
    dataSaver: false,
    player: { station: null, sleepEndsAt: null, sleepMinutes: null },
    aiEnabled: true,
    aiProvider: 'auto',
    aiStatus: {
      reachable: true,
      cloudflare: { configured: false, model: '@cf/ibm-granite/granite-4.0-h-micro' },
      gemini: { configured: true, model: 'gemini-flash-lite-latest' },
    },
    toolsDiagOpen: true,
    squelchMode: 'off',
    listenbrainz: { token: '', username: '', enabled: true, scrobbleCount: 0, lastScrobbled: '' },
    listenbrainzQueueCount: 0,
  });
  assert.match(html, /<details class="tools-diag-drawer"[^>]*>[\s\S]*?<div class="tools-diag-body">[\s\S]*?<div class="api-status-list">[\s\S]*?<div class="settings-row">[\s\S]*?<\/div>\s*<\/details>/);
});

test('Lyrics: cleanPlainLyrics strips LRC/ELRC timestamps, headers, and Lyrics.ovh prefix', () => {
  const raw = [
    'Paroles de la chanson Pearls par Sade',
    '[ar:Sade]',
    '[ti:Pearls]',
    '[00:38.27]There <00:38.50>is a woman in Somalia',
    '[00:43.70]Scraping for pearls on the roadside',
    '',
    '',
    '',
    '[00:48.10]There is a force stronger than nature',
  ].join('\n');
  const cleaned = cleanPlainLyrics(raw);
  assert.equal(
    cleaned,
    'There is a woman in Somalia\nScraping for pearls on the roadside\n\nThere is a force stronger than nature',
  );
});

test('Lyrics: extractAppleMusicLyrics joins syllable parts and preserves verse breaks', () => {
  const sample = {
    content: [
      {
        sectionBegin: 1000,
        text: [
          { text: 'There', part: false },
          { text: 'is', part: false },
          { text: 'a', part: false },
          { text: 'woman', part: false },
          { text: 'in', part: false },
          { text: 'Soma', part: true },
          { text: 'lia', part: false },
        ],
      },
      {
        sectionBegin: 5000,
        text: [
          { text: 'Scraping', part: false },
          { text: 'for', part: false },
          { text: 'pearls', part: false },
          { text: 'on', part: false },
          { text: 'the', part: false },
          { text: 'road', part: true },
          { text: 'side', part: false },
        ],
      },
    ],
  };
  assert.equal(
    extractAppleMusicLyrics(sample),
    'There is a woman in Somalia\n\nScraping for pearls on the roadside',
  );
});

test('Lyrics: isLyricsMatch verifies artist & title while rejecting wrong songs', () => {
  assert.equal(
    isLyricsMatch({
      expectedArtist: 'Pink Pantheress / Zara Larsson',
      expectedTitle: 'Stateside',
      matchedArtist: 'PinkPantheress',
      matchedTitle: 'Stateside (Radio Edit)',
    }),
    true,
  );
  assert.equal(
    isLyricsMatch({
      expectedArtist: 'PinkPantheress / Zara Larsson',
      expectedTitle: 'Stateside',
      matchedArtist: 'PinkPantheress',
      matchedTitle: 'Stateside (Radio Edit)',
    }),
    true,
  );
  assert.equal(
    isLyricsMatch({
      expectedArtist: 'Sade',
      expectedTitle: 'Pearls',
      matchedArtist: 'Sade',
      matchedTitle: 'Smooth Operator',
    }),
    false,
  );
});

test('Lyrics UI: renders Lyrics button next to Listen on and luminous sleeve overlay when open', () => {
  const html = renderNowPlayingPoster({
    player: { station: { stationuuid: 'st-1', name: 'KIIS FM', tags: ['pop'] }, status: 'playing', volume: 0.8, muted: false },
    nowPlaying: { stationuuid: 'st-1', kind: 'song', artist: 'Sade', title: 'Pearls', artworkUrl: 'https://example.com/art.jpg' },
    stationThumb: '',
    isFavourite: false,
    offline: false,
    lyrics: { open: true, status: 'ready', text: 'Line one\nLine two\n\nVerse two', source: 'LRCLIB', instrumental: false },
  });
  assert.match(html, /data-action="toggle-lyrics"/);
  assert.match(html, /data-action="open-listen-modal"/);
  assert.match(html, /poster-frame is-lyrics-open/);
  assert.match(html, /poster-lyrics-overlay/);
  assert.match(html, /lyrics-mini-art/);
  assert.match(html, /Lyrics via LRCLIB/);
  assert.ok(html.includes('<p class="lyrics-stanza"><span class="lyrics-line">Line one</span><span class="lyrics-line">Line two</span></p><p class="lyrics-stanza"><span class="lyrics-line">Verse two</span></p>'));
  assert.doesNotMatch(html, /data-action="focus-lyric"/);
  assert.doesNotMatch(html, />Done</);

  // Keeps lyrics overlay open during transient connecting/buffering on resume
  const bufferingHtml = renderNowPlayingPoster({
    player: { station: { stationuuid: 'st-1', name: 'KIIS FM', tags: ['pop'] }, status: 'buffering', volume: 0.8, muted: false },
    nowPlaying: { stationuuid: 'st-1', kind: 'song', artist: 'Sade', title: 'Pearls', artworkUrl: 'https://example.com/art.jpg' },
    stationThumb: '',
    isFavourite: false,
    offline: false,
    lyrics: { open: true, status: 'ready', text: 'Line one', source: 'LRCLIB', instrumental: false },
  });
  assert.match(bufferingHtml, /poster-frame is-lyrics-open/);
  assert.match(bufferingHtml, /poster-lyrics-overlay/);
  assert.match(bufferingHtml, /lyrics-track-title">Pearls</);
});
