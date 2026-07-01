const fs = require('fs/promises');
const path = require('path');
const axios = require('axios');
const { parse } = require('csv-parse/sync');

let cachedServers = [];
let lastFetch = 0;
let cachedCsv = '';
let lastCsvFetch = 0;
let refreshPromise = null;
let lastRefreshAttempt = 0;
const serverHealth = new Map();

const clampNumber = (value, min, max) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return min;
  return Math.min(max, Math.max(min, parsed));
};

const CACHE_TTL = Number(process.env.CACHE_TTL_MS || 30 * 60 * 1000);
const CSV_CACHE_TTL = Number(process.env.CSV_CACHE_TTL_MS || 30 * 60 * 1000);
const SERVER_LIST_BROWSER_MAX_AGE_SECONDS = Number(
  process.env.SERVER_LIST_BROWSER_MAX_AGE_SECONDS || 60,
);
const SERVER_LIST_CDN_MAX_AGE_SECONDS = Number(
  process.env.SERVER_LIST_CDN_MAX_AGE_SECONDS || 30 * 60,
);
const SMART_ROUTE_CDN_MAX_AGE_SECONDS = Number(
  process.env.SMART_ROUTE_CDN_MAX_AGE_SECONDS || 5 * 60,
);
const BALANCED_SERVER_CDN_MAX_AGE_SECONDS = Number(
  process.env.BALANCED_SERVER_CDN_MAX_AGE_SECONDS || 5 * 60,
);
const SERVER_LIST_STALE_WHILE_REVALIDATE_SECONDS = Number(
  process.env.SERVER_LIST_STALE_WHILE_REVALIDATE_SECONDS || 60 * 60,
);
const REFRESH_RETRY_COOLDOWN_MS = Number(
  process.env.REFRESH_RETRY_COOLDOWN_MS || 5 * 60 * 1000,
);
const MAX_SERVER_LIMIT = 250;
const DEFAULT_SERVER_LIMIT = 250;
const MIN_CACHE_SERVER_COUNT = Number(process.env.MIN_CACHE_SERVER_COUNT || 25);
const MIN_SPEED_BPS = Number(process.env.MIN_SPEED_BPS || 2_000_000);
const MIN_UPTIME_MS = Number(process.env.MIN_UPTIME_MS || 5 * 60 * 1000);
const MAX_PING_MS = Number(process.env.MAX_PING_MS || 650);
const PUBLIC_MIN_SPEED_BPS = Number(process.env.PUBLIC_MIN_SPEED_BPS || 500_000);
const PUBLIC_MAX_PING_MS = Number(process.env.PUBLIC_MAX_PING_MS || 1000);
const HEALTH_PENALTY_MS = clampNumber(
  process.env.HEALTH_PENALTY_MS || 45 * 60 * 1000,
  15 * 60 * 1000,
  60 * 60 * 1000,
);
const SMART_ROUTE_POOL_SIZE = clampNumber(
  process.env.SMART_ROUTE_POOL_SIZE || 20,
  10,
  20,
);
const VPNGATE_URL =
  process.env.VPNGATE_URL || 'https://www.vpngate.net/api/iphone/';
const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, '..', '.cache');
const SERVER_CACHE_FILE = path.join(CACHE_DIR, 'servers.json');
const RAW_CSV_CACHE_FILE = path.join(CACHE_DIR, 'raw.csv');
const SERVER_HEALTH_CACHE_FILE = path.join(CACHE_DIR, 'server-health.json');
const TARGET_COUNTRY_CODES = (process.env.TARGET_COUNTRY_CODES || 'JP,KR')
  .split(',')
  .map((code) => code.trim().toUpperCase())
  .filter(Boolean);
const TARGET_COUNTRY_POOL_SIZE = clampNumber(
  process.env.TARGET_COUNTRY_POOL_SIZE || 20,
  10,
  40,
);

const setNoStoreHeaders = (res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
};

const setServerListCacheHeaders = (res, query = {}) => {
  const mode = String(query.mode || 'default').toLowerCase();
  const isBalancedMode = ['arion', 'target', 'balanced', 'jk'].includes(mode);
  const cdnMaxAge = isBalancedMode
    ? BALANCED_SERVER_CDN_MAX_AGE_SECONDS
    : mode === 'best'
      ? SMART_ROUTE_CDN_MAX_AGE_SECONDS
      : SERVER_LIST_CDN_MAX_AGE_SECONDS;
  const cacheControl = [
    'public',
    `max-age=${SERVER_LIST_BROWSER_MAX_AGE_SECONDS}`,
    `s-maxage=${cdnMaxAge}`,
    `stale-while-revalidate=${SERVER_LIST_STALE_WHILE_REVALIDATE_SECONDS}`,
  ].join(', ');

  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('CDN-Cache-Control', `public, max-age=${cdnMaxAge}`);
  res.setHeader('Cloudflare-CDN-Cache-Control', `public, max-age=${cdnMaxAge}`);
  res.setHeader('Vary', 'Accept-Encoding');
};

const axiosConfig = {
  timeout: Number(process.env.VPNGATE_TIMEOUT_MS || 15000),
  headers: {
    'User-Agent':
      process.env.VPNGATE_USER_AGENT ||
      'ArionVPNBackend/1.0 (+https://kzovalabs.com)',
    Accept: 'text/csv,text/plain,*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    Connection: 'keep-alive',
  },
};

const blockedCountries = new Set([
  'Russian Federation',
  'Viet Nam',
  'Romania',
]);

let serverHealthLoaded = false;

const parseTimestampMs = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const saveDiskHealthCache = async () => {
  await ensureCacheDir();
  await fs.writeFile(
    SERVER_HEALTH_CACHE_FILE,
    JSON.stringify(
      {
        cachedAt: new Date().toISOString(),
        data: Object.fromEntries(serverHealth.entries()),
      },
      null,
      2,
    ),
  );
};

const loadDiskHealthCache = async () => {
  if (serverHealthLoaded) return;
  serverHealthLoaded = true;
  try {
    const raw = await fs.readFile(SERVER_HEALTH_CACHE_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    const entries = Object.entries(parsed.data || {});
    const now = Date.now();
    for (const [ipAddress, health] of entries) {
      const penaltyUntil = parseTimestampMs(health?.penaltyUntil);
      if (!health || penaltyUntil <= now) continue;
      serverHealth.set(ipAddress, {
        failures: Number(health.failures) || 1,
        reason: health.reason || 'connect_failed',
        country: health.country || null,
        appVersion: health.appVersion || null,
        platform: health.platform || null,
        lastFailureAt: health.lastFailureAt || new Date().toISOString(),
        penaltyUntil,
      });
    }
  } catch (_) {
    // Health cache is optional and will be recreated after the next report.
  }
};

const pruneExpiredHealth = () => {
  const now = Date.now();
  for (const [ipAddress, health] of serverHealth.entries()) {
    if (health.penaltyUntil <= now) serverHealth.delete(ipAddress);
  }
};

const getHealthPenalty = (ipAddress) => {
  pruneExpiredHealth();
  const health = serverHealth.get(ipAddress);
  if (!health) return 0;
  return Math.min(80, health.failures * 25);
};

const applyHealthPenalty = (server) => {
  const healthPenalty = getHealthPenalty(server.ipAddress);
  const healthScore = Math.max(0, (server.reliability || 0) - healthPenalty);
  return {
    ...server,
    healthPenalty,
    healthScore,
  };
};

const recordServerFailure = ({ ipAddress, reason, country, appVersion, platform }) => {
  if (!ipAddress || typeof ipAddress !== 'string') return null;

  pruneExpiredHealth();
  const current = serverHealth.get(ipAddress) || { failures: 0 };
  const failures = Math.min(5, current.failures + 1);
  const health = {
    failures,
    reason: String(reason || 'connect_failed').slice(0, 120),
    country: country ? String(country).slice(0, 80) : null,
    appVersion: appVersion ? String(appVersion).slice(0, 40) : null,
    platform: platform ? String(platform).slice(0, 40) : null,
    lastFailureAt: new Date().toISOString(),
    penaltyUntil: Date.now() + HEALTH_PENALTY_MS,
  };
  serverHealth.set(ipAddress, health);
  void saveDiskHealthCache().catch((error) => {
    console.warn('[Health] Failed to save server health cache:', error.message);
  });
  return health;
};

const calculateReliabilityScore = (record) => {
  const speed = parseInt(record.Speed, 10) || 0;
  const ping = parseInt(record.Ping, 10) || 999;
  const uptime = parseInt(record.Uptime, 10) || 0;
  const sessions = parseInt(record.NumVpnSessions, 10) || 0;
  const hostName = record['#HostName'] || '';
  const isPublicVpn = hostName.startsWith('public-vpn');

  const speedMbps = speed / 1_000_000;
  const speedScore = Math.min(100, (speedMbps / 100) * 100);
  const pingScore = Math.max(0, 100 - ping / 5);
  const uptimeHours = uptime / 3_600_000;
  const uptimeScore = Math.min(100, (uptimeHours / 1) * 100);

  let sessionScore;
  if (sessions === 0) sessionScore = 10;
  else if (sessions <= 5) sessionScore = 90;
  else if (sessions <= 20) sessionScore = 100 - (sessions - 5);
  else if (sessions <= 50) sessionScore = 70 - (sessions - 20);
  else sessionScore = Math.max(10, 40 - (sessions - 50));

  const publicBonus = isPublicVpn ? 15 : 0;
  const raw =
    speedScore * 0.35 +
    pingScore * 0.3 +
    uptimeScore * 0.2 +
    sessionScore * 0.15 +
    publicBonus;

  return Math.min(100, Math.max(0, Math.round(raw)));
};

const VPN_HOSTNAME_KEYWORDS = ['vpngate', 'softether', 'openvpn', 'vpn-gate', 'proxy'];

const calculateStealthScore = (server) => {
  let score = server.reliability || 0;

  // Strong bonus for port 443 (looks like HTTPS)
  if (server.remotePort === 443) score += 25;
  else score -= 30;

  // Bonus for high uptime — stable servers are less likely to be freshly blacklisted
  const uptimeHours = (server.uptime || 0) / 3_600_000;
  score += Math.min(15, uptimeHours * 3);

  // Penalty for high session count — busy servers attract DPI attention
  const sessions = server.load || 0;
  if (sessions > 50) score -= 15;
  else if (sessions > 20) score -= 5;
  else if (sessions <= 5) score += 10;

  // Penalty for hostnames containing VPN-related keywords (SNI leak risk)
  const hostName = String(server.hostName || server.id || '').toLowerCase();
  if (VPN_HOSTNAME_KEYWORDS.some((kw) => hostName.includes(kw))) {
    score -= 10;
  }

  // Public VPN servers are well-known and more likely to be blocked
  if (server.isPublicVpn) score -= 15;

  return Math.min(100, Math.max(0, Math.round(score)));
};

const getFlagEmoji = (countryCode) => {
  if (!countryCode || countryCode.length !== 2) return '🏳️';
  const codePoints = countryCode
    .toUpperCase()
    .split('')
    .map((char) => 127397 + char.charCodeAt());
  return String.fromCodePoint(...codePoints);
};

const clampLimit = (value) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SERVER_LIMIT;
  return Math.min(MAX_SERVER_LIMIT, parsed);
};

const sortBestFirst = (servers) => {
  return [...servers].sort((a, b) => {
    const aScore = a.healthScore ?? a.reliability ?? 0;
    const bScore = b.healthScore ?? b.reliability ?? 0;
    if (bScore !== aScore) return bScore - aScore;
    if (b.speed !== a.speed) return b.speed - a.speed;
    if (a.pingMs !== b.pingMs) return a.pingMs - b.pingMs;
    return (b.uptime || 0) - (a.uptime || 0);
  });
};

const shuffleTopPool = (servers, poolSize = SMART_ROUTE_POOL_SIZE) => {
  if (!servers || servers.length < 2) return servers || [];

  const poolLimit = Math.max(1, Math.min(poolSize, servers.length));
  const pool = servers.slice(0, poolLimit);
  const rest = servers.slice(poolLimit);

  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  return [...pool, ...rest];
};

const buildDiverseList = (servers) => {
  const grouped = {};
  for (const server of sortBestFirst(servers)) {
    if (!grouped[server.country]) grouped[server.country] = [];
    grouped[server.country].push(server);
  }

  const finalServers = [];
  const countries = Object.keys(grouped).sort();
  const maxLen = Math.max(...countries.map((country) => grouped[country].length), 0);

  for (let i = 0; i < maxLen; i++) {
    for (const country of countries) {
      if (grouped[country][i]) finalServers.push(grouped[country][i]);
    }
  }

  return finalServers;
};

const getLoadBalancedServers = (servers) => {
  if (!servers || servers.length < 10) return servers || [];

  const list = [...servers];
  const top10 = list.slice(0, 10);
  const rest = list.slice(10);

  for (let i = top10.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [top10[i], top10[j]] = [top10[j], top10[i]];
  }

  return [...top10, ...rest];
};

const normalizeCountry = (country) => {
  return String(country || '').trim().toLowerCase();
};

const countryMatches = (server, country) => {
  if (!country) return true;
  const normalized = normalizeCountry(country);
  return (
    normalizeCountry(server.country) === normalized ||
    normalizeCountry(server.countryCode) === normalized
  );
};

const isTargetCountryServer = (server) => {
  const countryCode = String(server.countryCode || '').toUpperCase();
  const country = normalizeCountry(server.country);
  return (
    TARGET_COUNTRY_CODES.includes(countryCode) ||
    country.includes('japan') ||
    country.includes('korea')
  );
};

const dedupeServers = (servers) => {
  const seen = new Set();
  const result = [];
  for (const server of servers) {
    const key = `${server.ipAddress || server.id || ''}:${server.countryCode || ''}`;
    if (key === ':' || seen.has(key)) continue;
    seen.add(key);
    result.push(server);
  }
  return result;
};

const interleaveCountryGroups = (groups, limit) => {
  const result = [];
  const maxLength = groups.reduce(
    (max, group) => Math.max(max, group.length),
    0,
  );

  for (let index = 0; index < maxLength && result.length < limit; index++) {
    for (const group of groups) {
      if (index >= group.length) continue;
      result.push(group[index]);
      if (result.length >= limit) break;
    }
  }

  return dedupeServers(result).slice(0, limit);
};

const buildTargetBalancedList = (servers, { limit, spread = true } = {}) => {
  const scoredServers = servers
    .filter(isTargetCountryServer)
    .map(applyHealthPenalty);
  const grouped = TARGET_COUNTRY_CODES.map((countryCode) => {
    const group = sortBestFirst(
      scoredServers.filter((server) => {
        const serverCountryCode = String(server.countryCode || '').toUpperCase();
        const country = normalizeCountry(server.country);
        if (serverCountryCode === countryCode) return true;
        if (countryCode === 'JP') return country.includes('japan');
        if (countryCode === 'KR') return country.includes('korea');
        return false;
      }),
    );
    return spread ? shuffleTopPool(group, TARGET_COUNTRY_POOL_SIZE) : group;
  });

  const balanced = interleaveCountryGroups(grouped, limit);
  if (balanced.length >= limit) return balanced;

  const fillers = dedupeServers(
    sortBestFirst(scoredServers).filter(
      (server) => !balanced.some((current) => current.ipAddress === server.ipAddress),
    ),
  );
  return dedupeServers([...balanced, ...fillers]).slice(0, limit);
};

const selectServersForMode = (servers, query = {}) => {
  const mode = String(query.mode || 'default').toLowerCase();
  const isBalancedMode = ['arion', 'target', 'balanced', 'jk'].includes(mode);
  const country = query.country || query.countryCode;
  const limit = clampLimit(query.limit);
  const spread = query.spread !== 'false';

  // Apply Firewall Bypass (port 443) and DPI Evasion filters
  let filteredServers = [...servers];
  const filterBy443 = query.firewallBypass === 'true';
  const dpiEvasionActive = query.dpiEvasion === 'true';

  if (filterBy443 || dpiEvasionActive) {
    let candidates = filteredServers;

    // DPI evasion implies port 443 enforcement
    if (filterBy443 || dpiEvasionActive) {
      candidates = candidates.filter((s) => s.remotePort === 443);
    }

    if (dpiEvasionActive) {
      // Exclude servers with DHCP failures
      candidates = candidates.filter((s) => {
        const health = serverHealth.get(s.ipAddress);
        if (health && health.failures > 0) {
          const reason = String(health.reason || '').toLowerCase();
          if (reason.includes('dhcp')) return false;
        }
        return true;
      });

      // Exclude servers whose hostnames leak VPN keywords through SNI
      candidates = candidates.filter((s) => {
        const hostName = String(s.hostName || s.id || '').toLowerCase();
        return !VPN_HOSTNAME_KEYWORDS.some((kw) => hostName.includes(kw));
      });

      // Compute stealth scores and sort by stealth priority
      candidates = candidates.map((s) => ({
        ...s,
        stealthScore: calculateStealthScore(s),
      }));
    }

    if (candidates.length > 0) {
      filteredServers = candidates;
    }
  }

  let list = country
    ? filteredServers.filter((server) => countryMatches(server, country))
    : [...filteredServers];

  list = list.map(applyHealthPenalty);

  if (isBalancedMode) {
    list = buildTargetBalancedList(filteredServers, { limit, spread });
  } else if (mode === 'best') {
    list = sortBestFirst(list);
    if (spread) list = shuffleTopPool(list);
  } else if (mode === 'country') {
    list = sortBestFirst(list).sort((a, b) => {
      const countryCompare = a.country.localeCompare(b.country);
      if (countryCompare !== 0) return countryCompare;
      return b.reliability - a.reliability;
    });
  } else {
    list = getLoadBalancedServers(buildDiverseList(list));
  }

  return {
    mode,
    country: country || (isBalancedMode ? TARGET_COUNTRY_CODES.join(',') : null),
    data: list.slice(0, limit),
  };
};

const parseCsvData = (csvData) => {
  const cleaned = csvData
    .split('\n')
    .filter((line) => !line.startsWith('*'))
    .join('\n');
  return parse(cleaned, { columns: true, skip_empty_lines: true });
};

const processServers = (records) => {
  return records
    .filter((record) => record.OpenVPN_ConfigData_Base64)
    .map((record) => {
      let configText = '';
      let protocol = 'tcp';
      let remotePort = 443;

      try {
        configText = Buffer.from(
          record.OpenVPN_ConfigData_Base64,
          'base64',
        ).toString('utf-8');
        const protoMatch = configText.match(/^proto\s+(tcp|udp)/m);
        if (protoMatch) protocol = protoMatch[1].toLowerCase();
        const remoteMatch = configText.match(/^remote\s+[\d.]+\s+(\d+)/m);
        if (remoteMatch) remotePort = parseInt(remoteMatch[1], 10);
      } catch (_) {
        // Bad VPNGate config rows are discarded by later filters if unusable.
      }

      const hostName = record['#HostName'] || '';
      const isPublicVpn = hostName.startsWith('public-vpn');
      const sessions = parseInt(record.NumVpnSessions, 10) || 0;
      const speed = parseInt(record.Speed, 10) || 0;
      const speedMbps = Math.max(speed / 1_000_000, 1);

      return {
        id: record.IP,
        source: 'vpngate',
        country: record.CountryLong,
        city: record.CountryLong,
        countryCode: record.CountryShort,
        flagEmoji: getFlagEmoji(record.CountryShort),
        ipAddress: record.IP,
        load: Math.min(95, Math.max(5, Math.floor((sessions / Math.max(speedMbps / 5, 1)) * 10))),
        pingMs: parseInt(record.Ping, 10) || 0,
        speed,
        uptime: parseInt(record.Uptime, 10) || 0,
        reliability: calculateReliabilityScore(record),
        isPremium: false,
        isPublicVpn,
        openVpnConfigBase64: record.OpenVPN_ConfigData_Base64,
        protocol,
        remotePort,
      };
    })
    .filter((server) => {
      if (blockedCountries.has(server.country)) return false;
      if (server.protocol !== 'tcp') return false;
      if (server.pingMs <= 0 || server.speed <= 0) return false;
      if (server.isPublicVpn) {
        if (server.speed < PUBLIC_MIN_SPEED_BPS) return false;
        if (server.pingMs > PUBLIC_MAX_PING_MS) return false;
        return true;
      }
      if (server.speed < MIN_SPEED_BPS) return false;
      if (server.uptime < MIN_UPTIME_MS) return false;
      if (server.pingMs > MAX_PING_MS) return false;
      return true;
    });
};

const ensureCacheDir = async () => {
  await fs.mkdir(CACHE_DIR, { recursive: true });
};

const saveDiskServerCache = async (servers, csvData) => {
  await ensureCacheDir();
  await fs.writeFile(
    SERVER_CACHE_FILE,
    JSON.stringify(
      {
        cachedAt: new Date().toISOString(),
        count: servers.length,
        data: servers,
      },
      null,
      2,
    ),
  );
  if (csvData) {
    await fs.writeFile(RAW_CSV_CACHE_FILE, csvData);
  }
};

const loadDiskServerCache = async () => {
  try {
    const raw = await fs.readFile(SERVER_CACHE_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.data) || parsed.data.length === 0) return [];
    cachedServers = parsed.data;
    lastFetch = parsed.cachedAt ? Date.parse(parsed.cachedAt) || Date.now() : Date.now();
    return cachedServers;
  } catch (_) {
    return [];
  }
};

const loadDiskRawCsvCache = async () => {
  try {
    const raw = await fs.readFile(RAW_CSV_CACHE_FILE, 'utf-8');
    if (!raw.trim()) return '';
    cachedCsv = raw;
    lastCsvFetch = Date.now();
    return cachedCsv;
  } catch (_) {
    return '';
  }
};

const fetchAndCacheServers = async () => {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    try {
      lastRefreshAttempt = Date.now();
      console.log('[Cache] Fetching fresh data from VPNGate...');
      const response = await axios.get(VPNGATE_URL, axiosConfig);
      const csvData = response.data;
      if (!csvData || csvData.length === 0) {
        throw new Error('VPNGate returned an empty response');
      }

      const records = parseCsvData(csvData);
      const parsedServers = processServers(records);
      if (parsedServers.length === 0) {
        throw new Error('No usable VPNGate servers parsed');
      }

      cachedCsv = csvData;
      lastCsvFetch = Date.now();
      cachedServers = sortBestFirst(parsedServers).slice(0, MAX_SERVER_LIMIT);
      lastFetch = Date.now();
      await saveDiskServerCache(cachedServers, csvData);
      console.log(
        `[Cache] Cached ${cachedServers.length} servers. Top reliability: ${cachedServers[0]?.reliability || 0}`,
      );
      return cachedServers;
    } catch (err) {
      console.error('[Cache] Fetch failed:', err.message);
      if (cachedServers.length > 0) return cachedServers;

      const diskServers = await loadDiskServerCache();
      if (diskServers.length > 0) {
        console.warn('[Cache] Using last-good disk cache.');
        return diskServers;
      }

      return [];
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
};

const shouldRefreshServerCache = () => {
  const now = Date.now();
  const isStale = now - lastFetch >= CACHE_TTL;
  const isTooSmall = cachedServers.length < MIN_CACHE_SERVER_COUNT;

  if (!isStale && !isTooSmall) return false;
  if (refreshPromise) return true;
  return now - lastRefreshAttempt >= REFRESH_RETRY_COOLDOWN_MS;
};

const parseVersionParts = (version) => {
  return String(version || '0.0.0')
    .split(/[+-]/)[0]
    .split('.')
    .map((part) => Number(part));
};

const compareVersions = (v1, v2) => {
  const parts1 = parseVersionParts(v1);
  const parts2 = parseVersionParts(v2);
  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const n1 = Number.isFinite(parts1[i]) ? parts1[i] : 0;
    const n2 = Number.isFinite(parts2[i]) ? parts2[i] : 0;
    if (n1 > n2) return 1;
    if (n1 < n2) return -1;
  }
  return 0;
};

const readPositiveInt = (value, fallback = 0) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const readHeader = (req, name) => {
  if (typeof req.get === 'function') return req.get(name);
  const headers = req.headers || {};
  return headers[name] || headers[name.toLowerCase()];
};

const isClientBuildAllowed = ({ clientVersion, clientBuild }) => {
  const minRequiredVersion = process.env.MIN_APP_VERSION || '1.0.1';
  const minRequiredBuild = readPositiveInt(
    process.env.MIN_APP_BUILD_NUMBER || '2',
    2,
  );
  const versionCompare = compareVersions(clientVersion, minRequiredVersion);

  if (versionCompare < 0) return false;
  if (versionCompare > 0) return true;

  return readPositiveInt(clientBuild, 0) >= minRequiredBuild;
};

const getRawServers = async (req, res) => {
  try {
    setServerListCacheHeaders(res, { mode: 'raw' });
    if (Date.now() - lastCsvFetch < CSV_CACHE_TTL && cachedCsv.length > 0) {
      res.setHeader('Content-Type', 'text/plain');
      return res.send(cachedCsv);
    }

    const response = await axios.get(VPNGATE_URL, axiosConfig);
    if (response.data && response.data.length > 0) {
      cachedCsv = response.data;
      lastCsvFetch = Date.now();
      await ensureCacheDir();
      await fs.writeFile(RAW_CSV_CACHE_FILE, cachedCsv);
    }

    res.setHeader('Content-Type', 'text/plain');
    return res.send(cachedCsv);
  } catch (error) {
    console.error('Error fetching CSV from VPNGate:', error.message);
    if (cachedCsv.length > 0 || (await loadDiskRawCsvCache())) {
      res.setHeader('Content-Type', 'text/plain');
      return res.send(cachedCsv);
    }
    return res.status(500).send('Error fetching server list');
  }
};

const getServers = async (req, res) => {
  try {
    setServerListCacheHeaders(res, req.query);
    const clientVersion =
      req.query.version || readHeader(req, 'X-App-Version') || '0.0.0';
    const clientBuild = req.query.build || readHeader(req, 'X-App-Build') || '0';

    if (!isClientBuildAllowed({ clientVersion, clientBuild })) {
      setNoStoreHeaders(res);
      return res.status(200).json({
        success: false,
        updateRequired: true,
        minVersion: process.env.MIN_APP_VERSION || '1.0.1',
        minBuild: readPositiveInt(process.env.MIN_APP_BUILD_NUMBER || '2', 2),
        message:
          'A new version of Arion VPN is available. Please update to the latest version to continue using the service.',
      });
    }

    if (shouldRefreshServerCache()) {
      await fetchAndCacheServers();
    }

    await loadDiskHealthCache();
    const selected = selectServersForMode(cachedServers, req.query);
    return res.status(200).json({
      success: true,
      count: selected.data.length,
      mode: selected.mode,
      country: selected.country,
      cacheAgeMs: lastFetch ? Date.now() - lastFetch : null,
      data: selected.data,
    });
  } catch (error) {
    setServerListCacheHeaders(res, req.query);
    console.error('Error serving VPNGate cache:', error.message);
    await loadDiskHealthCache();
    const selected = selectServersForMode(cachedServers, req.query);
    return res.status(200).json({
      success: true,
      count: selected.data.length,
      mode: selected.mode,
      country: selected.country,
      cacheAgeMs: lastFetch ? Date.now() - lastFetch : null,
      data: selected.data,
    });
  }
};

const reportServerFailure = async (req, res) => {
  setNoStoreHeaders(res);
  await loadDiskHealthCache();
  const health = recordServerFailure({
    ipAddress: req.body?.ipAddress,
    reason: req.body?.reason,
    country: req.body?.country,
    appVersion: req.get('X-App-Version') || req.body?.appVersion,
    platform: req.get('X-App-Platform') || req.body?.platform,
  });

  if (!health) {
    return res.status(400).json({
      success: false,
      error: 'ipAddress is required.',
    });
  }

  return res.status(200).json({
    success: true,
    failures: health.failures,
    penaltyUntil: new Date(health.penaltyUntil).toISOString(),
  });
};

const getStealthServers = async (req, res) => {
  try {
    // Camouflaged response: looks like a health monitoring endpoint
    setServerListCacheHeaders(res, { ...req.query, mode: 'best' });

    if (shouldRefreshServerCache()) {
      await fetchAndCacheServers();
    }

    await loadDiskHealthCache();

    // Force DPI-safe filtering
    const stealthQuery = {
      ...req.query,
      mode: req.query.mode || 'arion',
      firewallBypass: 'true',
      dpiEvasion: 'true',
    };
    const selected = selectServersForMode(cachedServers, stealthQuery);

    // Wrap in an innocuous-looking response shape
    return res.status(200).json({
      status: 'healthy',
      uptime: process.uptime(),
      version: '2.1.0',
      checks: {
        database: 'ok',
        cache: 'ok',
      },
      // The actual server data, keyed to look like diagnostic metrics
      metrics: {
        nodes: selected.data,
        nodeCount: selected.data.length,
        region: selected.country,
        routingMode: selected.mode,
        cacheAge: lastFetch ? Date.now() - lastFetch : null,
      },
    });
  } catch (error) {
    console.error('Error in stealth endpoint:', error.message);
    return res.status(200).json({
      status: 'degraded',
      uptime: process.uptime(),
      version: '2.1.0',
      checks: { database: 'ok', cache: 'stale' },
      metrics: { nodes: [], nodeCount: 0 },
    });
  }
};

if (
  process.env.NODE_ENV !== 'test' &&
  process.env.ENABLE_BACKGROUND_CACHE_REFRESH === 'true'
) {
  const refreshTimer = setInterval(fetchAndCacheServers, CACHE_TTL);
  if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
}

module.exports = {
  getServers,
  getRawServers,
  reportServerFailure,
  getStealthServers,
  fetchAndCacheServers,
  _private: {
    calculateReliabilityScore,
    calculateStealthScore,
    compareVersions,
    isClientBuildAllowed,
    countryMatches,
    getFlagEmoji,
    parseCsvData,
    processServers,
    selectServersForMode,
    sortBestFirst,
    shuffleTopPool,
    recordServerFailure,
    getHealthPenalty,
    shouldRefreshServerCache,
    buildTargetBalancedList,
    isTargetCountryServer,
    setNoStoreHeaders,
    setServerListCacheHeaders,
    loadDiskHealthCache,
    saveDiskHealthCache,
    saveDiskServerCache,
    loadDiskServerCache,
  },
};
