import test from 'node:test';
import assert from 'node:assert/strict';

import { validateTargetUrl, isOriginAllowed } from '../worker/src/security.js';
import { readOneIcyBlock, parseIcyMetadataString, decodeIcyBytes } from '../worker/src/icy.js';
import { extractBestIconFromHtml } from '../worker/src/faviconProxy.js';
import { parseAiJsonResponse, getAiStatus } from '../worker/src/aiClassify.js';
import {
  fixMojibake,
  decodeHtmlEntities,
  cleanRawStreamTitle,
  parseTrackString,
  classifyBroadcast,
  formatDisplayStationName,
  getStationInitials,
  hasNonLatinScript,
} from '../src/utils/textClean.js';
import { splitArtists, stripTitleDecorations } from '../src/api/artwork.js';
import { filterAndDedupeStations } from '../src/api/radioBrowser.js';
import { clampInkColor, relativeLuminance, hexToRgb, pickCuratedInk } from '../src/ui/colorSampler.js';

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
