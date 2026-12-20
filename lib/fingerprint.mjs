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
  SG: "en-SG",
  HK: "zh-HK",
  TW: "zh-TW",
  CN: "zh-CN",
  JP: "ja-JP",
  KR: "ko-KR",
  DE: "de-DE",
  FR: "fr-FR",
  NL: "nl-NL",
};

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
  return {
    id,
    seed,
    locale: resolvedLocale,
    timezone: resolvedTimezone,
    country: countryCode || null,
    viewport: { ...viewport },
  };
}
