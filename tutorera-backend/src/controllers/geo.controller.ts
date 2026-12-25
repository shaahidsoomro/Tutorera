import { Request, Response } from "express";
import axios from "axios";
import Country from "../models/Country.model";
import Region from "../models/Region.model";
import City from "../models/City.model";
import Locality from "../models/Locality.model";
import MarketConfig from "../models/MarketConfig.model";
import TutorProfile from "../models/TutorProfile.model";
import { SUPPORTED_CURRENCIES, getCountryByCode, getCitiesForCountry, MASTER_SUBJECTS, MASTER_LEVELS, EDUCATION_LEVELS_BY_COUNTRY } from "../config/geo/location";
import Subject from "../models/Subject.model";
import SchoolOffering from "../models/SchoolOffering.model";
import { normalizePostalResults } from "../utils/normalizePostalResults";

// Returns the canonical active subject names from the Subject catalogue,
// falling back to the static MASTER_SUBJECTS array until the DB is seeded.
async function getActiveSubjectNames(): Promise<string[]> {
  const rows = await Subject.find({ status: "active" }).select("name").sort({ displayOrder: 1, name: 1 }).lean();
  if (rows.length > 0) return rows.map((r) => r.name);
  return MASTER_SUBJECTS;
}

/** Public, read-only catalogue for subject landing pages. */
export const getSubjects = async (_req: Request, res: Response): Promise<void> => {
  const rows = await Subject.find({ status: "active" }).select("name slug category").sort({ displayOrder: 1, name: 1 }).lean();
  const subjects = rows.map((row) => ({ name: row.name, slug: row.slug, category: row.category }));
  res.json({ success: true, count: subjects.length, subjects });
};

export const getSchoolOfferings = async (req: Request, res: Response): Promise<void> => {
  const filter: Record<string, unknown> = { status: "active" };
  for (const key of ["boardCode", "qualificationCode", "classLevel"]) {
    if (typeof req.query[key] === "string" && String(req.query[key]).length <= 80) filter[key] = req.query[key];
  }
  const offerings = await SchoolOffering.find(filter).select("boardCode boardName qualificationCode qualificationName classLevel subject subjectDisplay aliases approvalLevel verificationNote").sort({ boardName: 1, qualificationName: 1, classLevel: 1, subjectDisplay: 1 }).lean();
  res.json({ success: true, count: offerings.length, offerings });
};

const pageSize = (value: unknown) => Math.min(Math.max(Number(value) || 25, 1), 100);
const safeSearch = (value: unknown) => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, 80);

export const getCountries = async (_req: Request, res: Response): Promise<void> => {
  // Public reads must not seed or overwrite administrator market/tax settings.
  // Provision markets through explicit migration/bootstrap operations instead.
  const markets = await MarketConfig.find({ isActive: true, launchStatus: { $in: ["live", "beta"] } }).sort({ launchStatus: 1, countryName: 1 }).lean();
  let countries = await Country.find({ iso2: { $in: markets.map((m) => m.countryCode) } }).lean();
  // Fallback to external API when database has no geo records
  if (countries.length === 0) {
    const apiCountries = await fetchCountriesFromApi();
    const apiMap = new Map(apiCountries.map((c: any) => [c.iso2, c]));
    countries = markets.map((m) => {
      const geo = apiMap.get(m.countryCode);
      return {
        _id: undefined,
        iso2: m.countryCode,
        iso3: m.iso3 || (geo as any)?.iso3,
        name: m.countryName,
        flag: (geo as any)?.flag || "🌐",
        curricula: [],
        timezones: m.timezones?.length ? m.timezones : (geo as any)?.timezones || [m.timezone],
        dialCode: m.dialCode || (geo as any)?.dialCode,
      } as any;
    });
  }
  const normalized = new Map(countries.map((country: any) => [country.iso2, country]));
  const list = markets.map((market) => {
    const geo = normalized.get(market.countryCode);
    return {
      id: geo?._id, code: market.countryCode, iso3: market.iso3 || geo?.iso3, name: market.countryName,
      currency: market.currency, currencySymbol: market.currencySymbol, phoneCode: market.dialCode || geo?.dialCode,
      flag: geo?.flag || "🌐", curricula: geo?.curricula || [], cities: [],
      defaultTimezone: market.timezone, timezones: market.timezones?.length ? market.timezones : geo?.timezones || [market.timezone],
      languages: market.supportedLanguages, launchStatus: market.launchStatus, onlineEnabled: market.onlineEnabled,
      homeTuitionEnabled: market.homeTuitionEnabled, paymentsEnabled: market.paymentsEnabled,
      payoutsEnabled: market.payoutsEnabled, featureFlags: market.featureFlags,
      // Market-relevant education levels first (e.g. GCSE/A-Level for GB
      // instead of Matric/O-Level) - the top-level `levels` field below stays
      // the Pakistan-flavored global list for backward compatibility with
      // any caller that isn't yet reading this per-country field.
      levels: EDUCATION_LEVELS_BY_COUNTRY[market.countryCode] || MASTER_LEVELS,
    };
  });
  const subjects = await getActiveSubjectNames();
  res.json({ success: true, count: list.length, countries: list, subjects, levels: MASTER_LEVELS, currencies: Object.values(SUPPORTED_CURRENCIES) });
};

// ── External geo API fallback helpers ────────────────────────────────────────
// When the database has no geo records (e.g. before the GeoNames import runs),
// these helpers fetch from free public APIs so the app still works out of the box.

async function fetchCountriesFromApi(): Promise<Record<string, unknown>[]> {
  try {
    const { data } = await axios.get("https://restcountries.com/v3.1/all?fields=name,cca2,cca3,currencies,flag,timezones,languages", { timeout: 10000 });
    return (Array.isArray(data) ? data : []).map((c: any) => ({
      iso2: c.cca2,
      iso3: c.cca3,
      name: c.name?.common || c.cca2,
      flag: c.flag || "🌐",
      timezones: c.timezones || [],
      languages: Object.values(c.languages || {}),
      curricula: [],
      dialCode: "",
    }));
  } catch {
    return [];
  }
}

async function fetchRegionsFromApi(countryCode: string): Promise<Record<string, unknown>[]> {
  try {
    const { data } = await axios.post("https://countriesnow.space/api/v0.1/countries/states", { country: countryCode }, { timeout: 10000 });
    const states = data?.data?.states || [];
    return states.map((s: any, i: number) => ({
      _id: `api-${countryCode}-${i}`,
      countryCode,
      code: s.state_code || s.name,
      name: s.name,
      enabled: true,
    }));
  } catch {
    return [];
  }
}

async function fetchCitiesFromApi(countryCode: string, query: string): Promise<Record<string, unknown>[]> {
  try {
    const { data } = await axios.post("https://countriesnow.space/api/v0.1/countries/cities", { country: countryCode }, { timeout: 10000 });
    const cities = data?.data || [];
    const filtered = query ? cities.filter((c: string) => c.toLowerCase().includes(query.toLowerCase())) : cities;
    return filtered.slice(0, 100).map((name: string, i: number) => ({
      _id: `api-${countryCode}-${i}`,
      countryCode,
      name,
      enabled: true,
    }));
  } catch {
    return [];
  }
}

// ── End external geo API fallback helpers ────────────────────────────────────

export const getRegions = async (req: Request, res: Response): Promise<void> => {
  const countryCode = String(req.query.country || "").toUpperCase();
  if (!countryCode) { res.status(400).json({ success: false, message: "country is required." }); return; }
  let regions = await Region.find({ countryCode, enabled: true }).sort({ name: 1 }).limit(pageSize(req.query.limit)).lean();
  if (regions.length === 0) {
    regions = await fetchRegionsFromApi(countryCode) as any;
  }
  res.json({ success: true, count: regions.length, regions });
};

export const getCities = async (req: Request, res: Response): Promise<void> => {
  const countryCode = String(req.query.country || "").toUpperCase();
  if (!countryCode) { res.status(400).json({ success: false, message: "country is required." }); return; }
  const limit = pageSize(req.query.limit);
  const query: Record<string, unknown> = { countryCode, enabled: true };
  if (req.query.region) query.region = req.query.region;
  if (req.query.q) query.name = { $regex: safeSearch(req.query.q), $options: "i" };
  if (req.query.cursor) query._id = { $gt: String(req.query.cursor) };
  let rows = await City.find(query).sort({ _id: 1 }).limit(limit + 1).lean();
  if (rows.length === 0) {
    const apiCities = await fetchCitiesFromApi(countryCode, String(req.query.q || ""));
    rows = apiCities.slice(0, limit + 1) as any;
  }
  const cities = rows.slice(0, limit);
  res.json({ success: true, count: cities.length, cities, nextCursor: rows.length > limit ? cities[cities.length - 1]?._id : null });
};

export const getLocalities = async (req: Request, res: Response): Promise<void> => {
  if (!req.query.city) { res.status(400).json({ success: false, message: "city is required." }); return; }
  const limit = pageSize(req.query.limit);
  const query: Record<string, unknown> = { city: req.query.city, enabled: true };
  if (req.query.q) query.name = { $regex: safeSearch(req.query.q), $options: "i" };
  if (req.query.cursor) query._id = { $gt: String(req.query.cursor) };
  const rows = await Locality.find(query).sort({ _id: 1 }).limit(limit + 1).lean();
  const localities = rows.slice(0, limit);
  res.json({ success: true, count: localities.length, localities, nextCursor: rows.length > limit ? localities[localities.length - 1]?._id : null });
};

/**
 * Lightweight, database-backed typeahead for the global marketplace.  It is
 * deliberately scoped to enabled markets and public tutor data: exact
 * addresses, contact details and disabled GeoNames inventory never leave the
 * API.  The browser can ask this endpoint as the user types rather than
 * downloading the world geography dataset.
 */
export const getGlobalSearch = async (req: Request, res: Response): Promise<void> => {
  const query = String(req.query.q || "").trim();
  if (query.length < 2) {
    res.status(400).json({ success: false, message: "Enter at least two characters to search." });
    return;
  }
  const limit = Math.min(Math.max(Number(req.query.limit) || 6, 1), 10);
  const pattern = new RegExp(safeSearch(query), "i");
  const markets = await MarketConfig.find({ isActive: true, launchStatus: { $in: ["live", "beta"] } })
    .select("countryCode")
    .lean();
  const countryCodes = markets.map((market) => market.countryCode);

  const [countries, cities, tutors, curricula, languages] = await Promise.all([
    Country.find({ iso2: { $in: countryCodes }, enabled: true, $or: [{ name: pattern }, { iso2: pattern }] })
      .select("iso2 iso3 name flag currencyCode timezones")
      .sort({ name: 1 }).limit(limit).lean(),
    City.find({ countryCode: { $in: countryCodes }, enabled: true, $or: [{ name: pattern }, { asciiName: pattern }] })
      .select("name asciiName countryCode regionCode timezone population")
      .sort({ population: -1, name: 1 }).limit(limit).lean(),
    TutorProfile.find({
      verificationStatus: "approved",
      countryCode: { $in: countryCodes },
      $or: [{ fullName: pattern }, { subjects: pattern }, { curricula: pattern }, { "languages.language": pattern }],
    })
      .select("fullName countryCode countryName city subjects curricula languages averageRating totalReviews teachingMode currency hourlyRate")
      .sort({ averageRating: -1, totalReviews: -1 }).limit(limit).lean(),
    TutorProfile.distinct("curricula", { verificationStatus: "approved", countryCode: { $in: countryCodes }, curricula: pattern }),
    TutorProfile.distinct("languages.language", { verificationStatus: "approved", countryCode: { $in: countryCodes }, "languages.language": pattern }),
  ]);

  const subjectNames = await getActiveSubjectNames();
  const subjects = subjectNames.filter((subject) => pattern.test(subject)).slice(0, limit);
  res.json({
    success: true,
    query,
    results: {
      countries,
      cities,
      subjects,
      curricula: curricula.filter(Boolean).slice(0, limit),
      languages: languages.filter(Boolean).slice(0, limit),
      tutors,
    },
  });
};

export const getCountryCities = async (req: Request, res: Response): Promise<void> => {
  const code = String(req.params.code || "").toUpperCase();
  const normalized = await City.find({ countryCode: code, enabled: true }).sort({ population: -1, name: 1 }).limit(100).lean();
  if (normalized.length) { res.json({ success: true, countryCode: code, cities: normalized }); return; }
  const country = getCountryByCode(code);
  if (!country) { res.status(404).json({ success: false, message: `Country with code '${code}' not found.` }); return; }
  res.json({ success: true, countryCode: country.code, countryName: country.name, cities: getCitiesForCountry(code) });
};

export const getCurrencies = async (_req: Request, res: Response): Promise<void> => {
  res.json({ success: true, currencies: Object.values(SUPPORTED_CURRENCIES) });
};

export const postalLookup = async (req: Request, res: Response): Promise<void> => {
  const query = String(req.query.q || "").trim();
  const country = String(req.query.country || "").toUpperCase();
  
  if (query.length < 2) {
    res.status(400).json({ success: false, message: "Enter at least two characters to search." });
    return;
  }
  
  try {
    const zipcodebaseKey = process.env.ZIPCODEBASE_API_KEY?.trim();
    if (zipcodebaseKey && country && /^[A-Z]{2}$/.test(country)) {
      const isPostalCode = /^[A-Z0-9][A-Z0-9 -]*$/i.test(query) && /\d/.test(query);
      const endpoint = isPostalCode
        ? "https://app.zipcodebase.com/api/v1/search"
        : "https://app.zipcodebase.com/api/v1/code/city";
      const params = isPostalCode
        ? { codes: query, country, unit: "km" }
        : { city: query, country, limit: 20 };
      try {
        const response = await axios.get(endpoint, {
          params,
          headers: { apikey: zipcodebaseKey },
          timeout: 5000,
        });
        res.json({
          success: true,
          provider: "zipcodebase",
          results: normalizePostalResults(response.data?.results || response.data?.data),
        });
        return;
      } catch (error) {
        console.warn("Zipcodebase postal lookup failed; falling back to GeoNames:", error);
      }
    }

    const username = process.env.GEONAMES_USERNAME || "demo";
    const isNumeric = /^\d+$/.test(query) || /^[A-Z0-9- ]+$/i.test(query);
    const param = isNumeric ? "postalcode_startsWith" : "placename_startsWith";
    const countryParam = country ? `&country=${country}` : "";
    
    const url = `http://api.geonames.org/postalCodeSearchJSON?${param}=${encodeURIComponent(query)}${countryParam}&maxRows=10&username=${username}`;
    
    const response = await axios.get(url);
    if (response.data && response.data.postalCodes) {
      res.json({ success: true, provider: "geonames", results: normalizePostalResults(response.data.postalCodes) });
    } else {
      res.json({ success: true, provider: "geonames", results: [] });
    }
  } catch (error) {
    console.error("GeoNames API Error:", error);
    res.status(500).json({ success: false, message: "Error fetching location data." });
  }
};
