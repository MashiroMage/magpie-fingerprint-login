import { createHash, randomBytes, randomUUID } from "node:crypto";

const LOCALE_TIMEZONES = [
  { locale: "en-US", timezone: "America/Los_Angeles" },
  { locale: "en-US", timezone: "America/New_York" },
  { locale: "en-GB", timezone: "Europe/London" },
  { locale: "zh-CN", timezone: "Asia/Shanghai" },
  { locale: "zh-TW", timezone: "Asia/Taipei" },
  { locale: "ja-JP", timezone: "Asia/Tokyo" },
  { locale: "ko-KR", timezone: "Asia/Seoul" },
];

const COUNTRY_LOCALES = {
  US: "en-US",
  CA: "en-CA",
  GB: "en-GB",
  AU: "en-AU",
  NZ: "en-NZ",
  IE: "en-IE",
  SG: "en-SG",
  HK: "zh-HK",
  TW: "zh-TW",
  CN: "zh-CN",
  JP: "ja-JP",
  KR: "ko-KR",
  DE: "de-DE",
  AT: "de-AT",
  CH: "de-CH",
  FR: "fr-FR",
  BE: "fr-BE",
  NL: "nl-NL",
  IT: "it-IT",
  ES: "es-ES",
  PT: "pt-PT",
  SE: "sv-SE",
  NO: "nb-NO",
  DK: "da-DK",
  FI: "fi-FI",
  PL: "pl-PL",
  CZ: "cs-CZ",
  BR: "pt-BR",
  MX: "es-MX",
  IN: "en-IN",
  TH: "th-TH",
  VN: "vi-VN",
  ID: "id-ID",
  MY: "ms-MY",
  PH: "en-PH",
  TR: "tr-TR",
  AE: "en-AE",
  ZA: "en-ZA",
};

const DEFAULT_SCREEN = { width: 1920, height: 1080 };

// Panel-friendly browser window viewports that sit naturally inside a 1920x1080 monitor.
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1280, height: 860 },
  { width: 1360, height: 820 },
];

function numberFrom(seed, offset, max) {
  const bytes = createHash("sha256").update(`${seed}:${offset}`).digest();
  return bytes.readUInt32BE(0) % max;
}

export function createFingerprint(seed = randomUUID(), { timezone = "", country = "", locale = "" } = {}) {
  const id = createHash("sha256").update(`${seed}:${randomBytes(16).toString("hex")}`).digest("hex").slice(0, 16);
  const fallback = LOCALE_TIMEZONES[numberFrom(seed, "region", LOCALE_TIMEZONES.length)];
  const countryCode = String(country || "").trim().toUpperCase();
  const resolvedLocale = String(locale || "").trim() || COUNTRY_LOCALES[countryCode] || fallback.locale;
  const resolvedTimezone = String(timezone || "").trim() || fallback.timezone;
  const viewport = VIEWPORTS[numberFrom(seed, "viewport", VIEWPORTS.length)];
  const screen = { ...DEFAULT_SCREEN };
  const maxX = Math.max(0, screen.width - viewport.width - 24);
  const maxY = Math.max(0, screen.height - viewport.height - 140);
  const windowPosition = {
    x: Math.min(maxX, 40 + numberFrom(seed, "win-x", 140)),
    y: Math.min(maxY, 20 + numberFrom(seed, "win-y", 56)),
  };
  return {
    id,
    seed,
    locale: resolvedLocale,
    timezone: resolvedTimezone,
    country: countryCode || null,
    screen,
    viewport: { ...viewport },
    windowPosition,
  };
}
