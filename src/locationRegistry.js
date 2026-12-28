const fs = require("fs");
const path = require("path");

const DEFAULT_LOCATION_REGISTRY_PATH = path.resolve(__dirname, "..", "locations.config.json");

function normalizeZones(zones) {
  return [...new Set((zones || []).map((zone) => String(zone || "").trim().toUpperCase()).filter(Boolean))];
}

function validateLocationRegistry(registry) {
  if (!registry || registry.schema_version !== 1 || !Array.isArray(registry.locations)) {
    throw new Error("Location registry must use schema_version 1 and contain a locations array.");
  }

  const ids = new Set();
  const labels = new Set();
  for (const location of registry.locations) {
    const id = String(location?.id || "").trim();
    const label = String(location?.scraper_label || "").trim();
    const zones = normalizeZones(location?.zones);
    if (!id || !label || !zones.length) {
      throw new Error("Every registry location requires id, scraper_label, and at least one zone.");
    }
    if (ids.has(id) || labels.has(label)) {
      throw new Error(`Duplicate location registry entry: ${id || label}.`);
    }
    ids.add(id);
    labels.add(label);
  }

  for (const [alias, zones] of Object.entries(registry.aliases || {})) {
    if (!String(alias).trim() || !normalizeZones(zones).length) {
      throw new Error("Every location alias requires a name and at least one zone.");
    }
  }

  for (const item of registry.profiles?.daily || []) {
    if (!ids.has(String(item))) {
      throw new Error(`Daily location profile references unknown location id: ${item}.`);
    }
  }
  return registry;
}

const REGISTRY_CACHE = new Map();

function loadLocationRegistry(registryPath = DEFAULT_LOCATION_REGISTRY_PATH) {
  const resolvedPath = path.resolve(registryPath);
  const stat = fs.statSync(resolvedPath);
  const cached = REGISTRY_CACHE.get(resolvedPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs
      && cached.size === stat.size && cached.ino === stat.ino) {
    return cached.registry;
  }
  const registry = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  validateLocationRegistry(registry);
  const result = { ...registry, __path: resolvedPath };
  REGISTRY_CACHE.set(resolvedPath, {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
    registry: result
  });
  return result;
}

function getProfileLocations(profileName, registry = loadLocationRegistry()) {
  const byId = new Map(registry.locations.map((location) => [location.id, location.scraper_label]));
  return (registry.profiles?.[profileName] || []).map((item) => byId.get(item) || String(item));
}

function getDailyLocations(registry = loadLocationRegistry()) {
  return getProfileLocations("daily", registry);
}

function buildLocationZones(registry = loadLocationRegistry()) {
  const mapping = {};
  for (const location of registry.locations) {
    mapping[location.scraper_label] = normalizeZones(location.zones);
  }
  for (const [alias, zones] of Object.entries(registry.aliases || {})) {
    mapping[alias] = normalizeZones(zones);
  }
  return mapping;
}

function buildGeoLocationOverrides(registry = loadLocationRegistry()) {
  const overrides = {};
  for (const location of registry.locations) {
    const geo = location?.discovercars?.geo;
    if (!geo) {
      continue;
    }
    overrides[location.scraper_label] = {
      latitude: Number(geo.latitude),
      longitude: Number(geo.longitude),
      radiusMeters: Number(geo.radius_meters),
      geoLocationName: String(geo.name || location.scraper_label)
    };
  }
  return overrides;
}

function buildPinnedLocationIds(registry = loadLocationRegistry()) {
  const ids = {};
  for (const location of registry.locations) {
    if (!location.discovercars?.require_place_id && location.discovercars?.place_id == null) continue;
    const id = Number(location.discovercars.place_id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new Error(`Invalid required DiscoverCars place ID: ${location.scraper_label}`);
    }
    ids[location.scraper_label] = id;
  }
  return ids;
}

// A search lists every nearby MM point; only the point that sells this zone may set its price.
function normalizeStationName(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2010-\u2015]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();
}

function buildMmStationsByLocation(registry = loadLocationRegistry()) {
  const stations = {};
  for (const location of registry.locations) {
    const station = normalizeStationName(location.discovercars?.mm_station);
    if (station) stations[location.scraper_label] = station;
  }
  return stations;
}

function selectLocationCandidates(location, candidates, pinnedLocationIds = {}) {
  const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
  const requested = normalize(location);
  if (!requested) return [];
  const pinned = Object.entries(pinnedLocationIds).find(([label]) => normalize(label) === requested);
  if (pinned) return [{ placeID: pinned[1], place: location }];

  const cityMatches = candidates.filter((item) => normalize(item?.city) === requested);
  const exactMatches = candidates.filter((item) => normalize(item?.place) === requested);
  // Only a city-name request may broaden to other points in that city.
  const ordered = cityMatches.length
    ? [...cityMatches.filter((item) => /all locations/i.test(String(item.place || ""))), ...cityMatches]
    : exactMatches;
  const seen = new Set();
  return ordered.filter((item) => {
    const id = String(item?.placeID || "").trim();
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

module.exports = {
  buildGeoLocationOverrides,
  buildLocationZones,
  buildMmStationsByLocation,
  buildPinnedLocationIds,
  getDailyLocations,
  getProfileLocations,
  loadLocationRegistry,
  normalizeStationName,
  selectLocationCandidates,
};
