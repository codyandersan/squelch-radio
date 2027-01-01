/**
 * SQUELCH — Central Tunable Configuration
 */

export const CONFIG = {
  appName: 'SQUELCH',
  appUserAgent: 'SquelchRadio/1.0 (https://github.com/codyandersan)',

  workerBaseUrl:
    (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_WORKER_URL) ||
    (typeof window !== 'undefined' && ['localhost', '127.0.0.1'].includes(window.location.hostname) ? 'http://127.0.0.1:8787' : 'https://squelch-radio-worker.prakhar-ad-tr.workers.dev'),

  radioBrowser: {
    serversEndpoint: 'https://all.api.radio-browser.info/json/servers',
    fallbackServers: [
      'https://de1.api.radio-browser.info',
      'https://nl1.api.radio-browser.info',
      'https://at1.api.radio-browser.info',
    ],
    serverListRefreshMs: 6 * 60 * 60 * 1000,
    defaultLimit: 40,
    requestTimeoutMs: 7000,
  },

  polling: {
    intervalMs: 15_000,
    backgroundIntervalMs: 35_000,
    maxConsecutiveFailures: 4,
    backoffMultiplier: 2,
    maxBackoffMs: 120_000,
    // Hold last valid song for 1 poll cycle if a brief slogan/bumper flashes mid-song
    bumperHoldPolls: 1,
  },

  audio: {
    stallTimeoutMs: 14_000,
    maxReconnectAttempts: 4,
    reconnectBaseDelayMs: 1500,
    healthyPlayResetMs: 12_000,
    maxReconnectDelayMs: 15_000,
    dataSaverMaxBitrate: 96,
  },

  cache: {
    artworkTtlMs: 7 * 24 * 60 * 60 * 1000,
    artworkMaxEntries: 300,
    faviconTtlMs: 14 * 24 * 60 * 60 * 1000,
    faviconMaxEntries: 400,
    directoryFacetsTtlMs: 24 * 60 * 60 * 1000,
  },

  talkDetection: {
    strictTalkKeywords: [
      'news',
      'news bulletin',
      'headlines',
      'weather',
      'traffic',
      'traffic update',
      'podcast',
      'interview',
      'call in',
      'phone in',
      'morning show',
      'drive time',
      'sports update',
    ],
    adPatterns: [
      /\bspot\s+block\s+(start|end)\b/i,
      /\b(?:stop[\s_-]?set|ad[\s_-]?break|spot[\s_-]?break)\b/i,
      /\b(advert|advertisement|commercial|commercial\s+break|sponsored|sponsor\s+message|paid\s+programming|brought\s+to\s+you\s+by|underwrit(?:ing|ten\s+by)|public\s+service\s+announcement)\b/i,
      /(?:,\s*inc\.?\b|\binc\.|\b(?:llc|ltd\.?|corp\.?|llp|pvt\.?\s*ltd\.?)\b)/i,
      /\b(technologies|insurance|automotive|motors|dealership|pharmacy|realty|attorneys?)\b/i,
      /[®™]/,
    ],
    talkStationTags: [
      'talk',
      'news',
      'sports',
      'public radio',
      'politics',
      'spoken',
      'information',
      'comedy',
      'podcast',
      'business',
    ],
    showMixPatterns: [
      /\b(?:mini|mega)\s*mix\b/i,
      /\bnon[\s-]?stop\s+mix\b/i,
      /\bguest\s+mix\b/i,
      /\bdj\s+set\b/i,
      /\blive\s+set\b/i,
      /\bmix\s*#?\d+\b/i,
      /\bepisode\s*#?\d+\b/i,
      /\bwith\s+dj\b/i,
      /\(r\)\s*$/i,
    ],
    sloganPatterns: [
      /#1\s+hit\s+music/i,
      /\bhit\s+music\s+station\b/i,
      /\bbest\s+mix\b/i,
      /\bnon[\s-]?stop\s+(music|hits)\b/i,
      /\blisten\s+live\b/i,
      /\bnow\s+playing\b/i,
      /\byour\s+home\s+for\b/i,
      /\ball\s+the\s+hits\b/i,
      /\btoday'?s\s+best\b/i,
      /\bcommercial[\s-]?free\b/i,
      /\byou'?re\s+listening\s+to\b/i,
      /\bcoming\s+up\s+next\b/i,
      /\btext\s+.{1,24}\s+to\s+\d{3,}\b/i,
    ],
    urlOrJunkPatterns: [
      /^https?:\/\//i,
      /^www\./i,
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(com|org|net|fm|io|co|uk|de|fr|radio|tv|stream|live|info|au|ca|in|jp)\b/i,
      /^\s*[-–—|•:]+\s*$/,
      /^\d{2,4}\.\d\s*(fm|am)?$/i,
      /^track\s*\d+$/i,
      /^(unknown|untitled)$/i,
    ],
  },

  palette: {
    defaultInk: '#46ABA0',
    curatedInks: [
      '#46ABA0',
      '#E63B2E',
      '#E09F1F',
      '#2B7DE9',
      '#D94E8F',
      '#4EA832',
      '#E0631E',
      '#9072E8',
    ],
    minLuminance: 0.16,
    maxLuminance: 0.56,
    minSaturation: 0.34,
  },

  copy: {
    idleHeadline: 'TUNE IN',
    idleSubline: 'Pick a frequency from the grid.',
    connectingHeadline: 'TUNING',
    connectingSubline: 'Locking onto the carrier...',
    bufferingHeadline: 'BUFFERING',
    bufferingSubline: 'Waiting on the tower...',
    adHeadline: 'AD BREAK',
    adSubline: 'Paying the bills...',
    talkHeadline: 'JUST TALKING',
    talkSubline: 'On air: live talk, news, or chatter.',
    liveSubline: 'Live broadcast — no track info.',
    noMetaHeadline: 'ON AIR',
    noMetaSubline: 'Station does not broadcast track titles.',
    deadAirHeadline: 'DEAD AIR',
    deadAirSubline: 'Stream went silent or refused to connect.',
    offlineHeadline: 'NO SIGNAL',
    offlineSubline: 'You are offline. Shell is ready when the network returns.',
  },
};
