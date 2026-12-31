<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.png">
  <img src="docs/banner.png" alt="Squelch. Radio. Ads not included.">
</picture>

Squelch is a free web radio player. It shows the song that's playing, with its album art, and it has no ads of its own. You can use it at [squelch.prakhartri.me](https://squelch.prakhartri.me).

I made it because the free options I tried each got something wrong. [myradioglobal](https://myradioglobal.com/) has blurry station logos and doesn't show song names, even though the streams send them. [Transistor](https://codeberg.org/y20k/transistor) works but is bare, and it sometimes breaks on song titles. [TuneIn](https://tunein.com/) and [Radio Garden](https://radio.garden/) pushed ads or a paid plan on me, and [iHeart](https://www.iheart.com/) isn't available in my country.

> The name is a radio term. The squelch circuit is the part that mutes the hiss when there's no signal.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/strip-dark.png">
  <img src="docs/strip.png" alt="Three Squelch screens: a song playing on an orange screen, another song on red, and an ad break on pink.">
</picture>

## What it does

**Lots of stations**

- Plays stations from [Radio Browser](https://www.radio-browser.info), which lists more than 50,000 of them from all over the world. Some are dead, but there's plenty left.
- Search by name, then narrow it down by country, language, genre, codec or minimum bitrate. Or just look at what's trending, top voted or popular.
- "Near me" finds stations around you, if you let it use your location.
- "Vibe" lets you type a mood in plain words and turns it into a search.
- There's a dial view, if you'd rather flick through stations like on an old radio.
- Got your own stream? Paste the link and it plays.

**Knows what's playing**

- Shows the song title and artist, fetches the album art and colours the screen to match.
- Some rows in the station list show the current song before you press play.
- Says "Ad break", "Just talking" or "Dead air" instead of showing a junk title.
- **True Squelch:** during ads it can mute until the music is back, or jump to the next station. It's off until you turn it on.
- Got it wrong? Flag the station and tell it whether it's playing a track, a show, talk or an ad.
- Shows lyrics when it can find them.
- Opens the song in Spotify, YouTube Music or Apple Music.

**Keeps track**

- Save stations, export them as JSON or M3U (works in VLC and mpv), and import JSON, M3U or PLS files.
- Keeps your recent stations and a log of the songs you heard.
- Charts your listening minutes for the last 14 days.
- Makes a weekly "pressing receipt" of your listening that you can save as an image.
- Scrobbles to [ListenBrainz](https://listenbrainz.org) if you connect your account.

**Show it off**

- Share a station as a link.
- Save a poster of what's playing, in story, square or desktop size.
- Copy a live badge for a station to put in your own README.

**The small stuff**

- Sleep timer (15, 30, 45 or 60 minutes) that you can extend.
- Data saver mode, which prefers lighter streams and skips album art.
- Lock screen controls and a dark theme.
- Installs as an app from your browser.
- Keyboard shortcuts on desktop: `Space` to play or pause, `M` to mute, `[` and `]` for the previous and next station, `F` to save a station, `/` to search, `D` for dark or light.

There are no accounts and no analytics. Your saved stations and history stay in your browser.

## How it works

Station data comes from [Radio Browser](https://www.radio-browser.info), a public, community-run database. The page asks one of their servers, and if that one is down it tries another. When you press play it also tells Radio Browser that the station was played, which is how they rank stations.

Radio Browser doesn't have song titles. Radio streams carry the current title inside the audio, but a browser can't read it. So a small Cloudflare Worker opens the stream, reads one title, and closes it again. While something is playing, the page asks the Worker every 15 seconds, and the Worker remembers each answer for about 12 seconds so one popular station isn't hit over and over.

Album art comes from the iTunes Search API first. If iTunes has no match, the Worker tries Deezer and then MusicBrainz with the Cover Art Archive. Station logos come from Radio Browser. Many are tiny, so Squelch asks for a bigger size where it can, and otherwise the Worker looks for a better icon on the station's website.

Browsers also refuse to play `http://` audio on an `https://` page, so the Worker passes those streams through.

To decide whether a title is a song, an ad or talk, Squelch checks for words like "news", "traffic" or "ad break" and a few patterns first. Titles that still look odd go to a small AI model, described at the end of this file.

## Run it yourself

You need Node.js.

```bash
npm install
npm --prefix worker install
npm test                     # unit tests
npm --prefix worker run dev  # the Worker, on localhost:8787
npm run dev                  # the site, on localhost:5173 (run this in a second terminal)
```

On Android with Termux the Worker's normal dev command doesn't run. Use `npm run worker:local` for the Worker and `npm run dev:termux` for the site.

## Put your own copy online

This all fits in Cloudflare's free tier.

1. Deploy the Worker. Run `npx wrangler login` in the `worker` folder, then `npm run deploy`. Copy the Worker URL it prints. Opening `<that url>/api/health` should answer with `{"ok":true,...}`.
2. Deploy the site to Cloudflare Pages. Connect this repo, pick the Vite preset, use `npm run build` as the build command and `dist` as the output folder. Add an environment variable called `VITE_WORKER_URL` and set it to your Worker URL.
3. Tell the Worker which site may use it. In `worker/wrangler.toml`, set `ALLOWED_ORIGINS` to your Pages address (and `http://localhost:5173` if you still develop locally), then run `npm run deploy` in `worker` again.

Without step 3 the Worker refuses requests from your site. That's on purpose, so nobody can use your Worker as a free proxy.

## Settings

Most things you'd want to change are in `src/config.js`: how often it polls, the words that mark a title as talk or an ad, cache times, the colours it can pick, and the wording of "Ad break", "Just talking" and the rest. Timeouts and cache times for the Worker are in `worker/wrangler.toml`.

## What doesn't work well

- Some stations send no song info at all, mostly public radio and some AAC or HLS streams. Squelch notices on the first check, stops asking, and just shows the station.
- Telling a song from an ad or a show is a guess, and it gets it wrong sometimes.
- Station data is only as good as Radio Browser's. Some stations in it are dead or labelled wrongly.
- A few station logos block the colour picking. When that happens Squelch uses one of a set of ready-made colours.
- Very long sessions on a station that goes through the Worker's `http://` relay can drop. The player reconnects on its own. Streams that are already `https://` don't touch the Worker.

## Thanks

[Radio Browser](https://www.radio-browser.info) for the stations, the iTunes Search API, Deezer, MusicBrainz and the Cover Art Archive for album art, [LRCLIB](https://lrclib.net), Lyrics.ovh and others for lyrics, [hls.js](https://github.com/video-dev/hls.js) for HLS streams, and Cloudflare for hosting. The fonts are Anton, IBM Plex Sans and Noto Sans Devanagari. Squelch isn't affiliated with any of them.

MIT licensed. See [LICENSE](LICENSE).

> A small AI model (Cloudflare Workers AI, or Gemini Flash-Lite if you add a key) is asked about titles the word checks can't settle, to decide whether it's a song, an ad or talk. It only sees the stream's title text and the station's name and tags, and the answers are cached for a week so it's rarely called.
