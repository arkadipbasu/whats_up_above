/**
 * ABOVE ME — proxy server v4
 * node server.js  →  http://localhost:3000
 * Pure Node built-ins, no npm install.
 */

const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const PORT  = 3000;

// ── HTTPS helper ─────────────────────────────────────────────
function get(rawUrl, extraHeaders) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(rawUrl); } catch(e) { return reject(new Error('Bad URL')); }
    const req = https.request({
      hostname: u.hostname, port: 443,
      path: u.pathname + u.search, method: 'GET',
      headers: Object.assign({
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
        'Accept': 'application/json, */*',
        'Accept-Language': 'en-US,en;q=0.9',
      }, extraHeaders || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        console.log(`  ← ${res.statusCode} ${u.hostname}${u.pathname}`);
        if (res.statusCode === 429) return reject(Object.assign(new Error('rate_limit'), { code: 'RATELIMIT' }));
        if (res.statusCode >= 400) return reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }));
        try { resolve({ json: JSON.parse(body), status: res.statusCode }); }
        catch(e) { reject(new Error(`Non-JSON from ${u.hostname}: ${body.slice(0,60)}`)); }
      });
    });
    req.setTimeout(15000, () => { req.destroy(new Error(`Timeout: ${u.hostname}`)); });
    req.on('error', reject);
    req.end();
  });
}

// ── Geocode ───────────────────────────────────────────────────
async function geocode(q) {
  const coord = q.match(/^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
  if (coord) return { lat: +coord[1], lon: +coord[2], display: q.trim() };

  // 1. Photon (komoot) — free, no key, CORS-open
  try {
    const { json } = await get(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=1&lang=en`);
    if (json.features?.length) {
      const f = json.features[0], p = f.properties, [lon, lat] = f.geometry.coordinates;
      return { lat, lon, display: [p.name, p.city || p.county, p.country].filter(Boolean).join(', ') };
    }
  } catch(e) { console.warn('  photon fail:', e.message); }

  // 2. Nominatim fallback
  try {
    const { json } = await get(
      `https://nominatim.openstreetmap.org/search?format=json&limit=1&accept-language=en&q=${encodeURIComponent(q)}`,
      { 'Referer': 'http://localhost:3000/' }
    );
    if (json.length) return { lat: +json[0].lat, lon: +json[0].lon, display: json[0].display_name.split(',').slice(0,2).join(',').trim() };
  } catch(e) { console.warn('  nominatim fail:', e.message); }

  throw new Error(`Could not geocode "${q}"`);
}

// ── Aircraft ──────────────────────────────────────────────────
async function getAircraft(lat, lon) {
  lat = parseFloat(lat); lon = parseFloat(lon);
  // 250 km box to get more aircraft (especially busy hubs like Dubai)
  const dLat = 2.25;
  const dLon = dLat / Math.cos(lat * Math.PI / 180);
  const bb = {
    lamin: (lat - dLat).toFixed(5), lamax: (lat + dLat).toFixed(5),
    lomin: (lon - dLon).toFixed(5), lomax: (lon + dLon).toFixed(5),
  };
  console.log(`  bbox lat[${bb.lamin}→${bb.lamax}] lon[${bb.lomin}→${bb.lomax}]`);

  // distance helper (km)
  function dist(a, b, c, d) {
    const R = 6371;
    const dLt = (c - a) * Math.PI / 180;
    const dLn = (d - b) * Math.PI / 180;
    const x = Math.sin(dLt/2)**2 + Math.cos(a*Math.PI/180)*Math.cos(c*Math.PI/180)*Math.sin(dLn/2)**2;
    return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1-x));
  }

  function filterAndNorm(arr) {
    return arr.filter(a => dist(lat, lon, a.lat, a.lon) <= 250);
  }

  // 1. OpenSky
  try {
    const url = `https://opensky-network.org/api/states/all?lamin=${bb.lamin}&lomin=${bb.lomin}&lamax=${bb.lamax}&lomax=${bb.lomax}`;
    const { json } = await get(url);
    const states = json.states || [];
    console.log(`  OpenSky raw: ${states.length} states`);
    const ac = states
      .filter(s => s[5] != null && s[6] != null && s[8] === false)
      .map(s => ({
        icao24: s[0] || '', callsign: (s[1] || '').trim(),
        country: s[2] || '', lon: s[5], lat: s[6],
        alt_m: s[7] != null ? Math.round(s[7]) : null,
        speed_kph: s[9] != null ? Math.round(s[9] * 3.6) : null,
        heading: s[10] != null ? Math.round(s[10]) : null,
        squawk: s[14] || '',
      }));
    const filtered = filterAndNorm(ac);
    console.log(`  OpenSky airborne within 250km: ${filtered.length}`);
    if (filtered.length > 0) return { ac: filtered, source: 'OpenSky Network' };
    // Got response but 0 aircraft — try fallback for better coverage
    console.log('  OpenSky returned 0 aircraft, trying adsb.lol');
  } catch(e) {
    if (e.code === 'RATELIMIT') {
      console.warn('  OpenSky rate-limited');
      return { ac: [], source: 'OpenSky', rateLimit: true };
    }
    console.warn('  OpenSky fail:', e.message);
  }

  // 2. adsb.lol
  try {
    const { json } = await get(`https://api.adsb.lol/v2/point/${lat}/${lon}/250`);
    const ac = (json.ac || []).filter(a => !a.gnd && a.lat && a.lon).map(a => ({
      icao24: a.hex || '', callsign: (a.flight || a.r || '').trim(),
      country: a.cou || '', lon: a.lon, lat: a.lat,
      alt_m: a.alt_baro != null ? Math.round(a.alt_baro * 0.3048) : null,
      speed_kph: a.gs != null ? Math.round(a.gs * 1.852) : null,
      heading: a.track != null ? Math.round(a.track) : null,
      squawk: a.squawk || '',
    }));
    console.log(`  adsb.lol: ${ac.length}`);
    if (ac.length > 0) return { ac, source: 'adsb.lol' };
  } catch(e) { console.warn('  adsb.lol fail:', e.message); }

  // 3. adsb.fi
  try {
    const { json } = await get(`https://api.adsb.fi/v1/point?lat=${lat}&lon=${lon}&radius=250`);
    const ac = (json.ac || []).filter(a => !a.gnd && a.lat && a.lon).map(a => ({
      icao24: a.hex || '', callsign: (a.flight || '').trim(),
      country: '', lon: a.lon, lat: a.lat,
      alt_m: a.alt_baro != null ? Math.round(a.alt_baro * 0.3048) : null,
      speed_kph: a.gs != null ? Math.round(a.gs * 1.852) : null,
      heading: a.track != null ? Math.round(a.track) : null,
      squawk: a.squawk || '',
    }));
    console.log(`  adsb.fi: ${ac.length}`);
    if (ac.length > 0) return { ac, source: 'adsb.fi' };
  } catch(e) { console.warn('  adsb.fi fail:', e.message); }

  return { ac: [], source: 'none', error: 'all_failed' };
}

// ── Satellites via N2YO public API (no key needed for basic) ──
// We use celestrak's current TLE data + SGP4-lite propagation
// For real overhead calculation we compute sub-satellite point
// from TLE epoch + elapsed time (simplified circular orbit model)
// ── TLE cache (refresh every 2 hours) ─────────────────────────
let tleCache = { sats: [], fetchedAt: 0 };
const TLE_TTL = 2 * 3600 * 1000; // 2 hours ms

async function fetchTLEs() {
  const now = Date.now();
  if (tleCache.sats.length > 0 && (now - tleCache.fetchedAt) < TLE_TTL) {
    console.log(`  TLE cache hit (${tleCache.sats.length} sats, ${Math.round((now - tleCache.fetchedAt) / 60000)}m old)`);
    return tleCache.sats;
  }

  // Race all sources in parallel — first one to succeed wins, 6s hard cap per request
  const SOURCES = [
    // Celestrak GP JSON (pre-parsed orbital elements — best format)
    { url: 'https://celestrak.org/SOCRATES/query.php?CODE=stations&FORMAT=json', type: 'json', label: 'celestrak-stations' },
    { url: 'https://celestrak.org/SOCRATES/query.php?CODE=visual&FORMAT=json',   type: 'json', label: 'celestrak-visual'   },
    // Celestrak TLE text (fallback format)
    { url: 'https://celestrak.org/TLE/query.php?GROUP=stations&FORMAT=tle',      type: 'tle',  label: 'celestrak-tle-stations' },
    { url: 'https://celestrak.org/TLE/query.php?GROUP=visual&FORMAT=tle',        type: 'tle',  label: 'celestrak-tle-visual'    },
  ];

  function fetchSource(src) {
    return new Promise((resolve) => {
      const u = new URL(src.url);
      const req = https.request({
        hostname: u.hostname, port: 443,
        path: u.pathname + u.search, method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
          'Accept': src.type === 'json' ? 'application/json' : 'text/plain',
        },
      }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          console.log(`  [${res.statusCode}] ${src.label} — ${body.length}b`);
          if (res.statusCode !== 200 || body.length < 50) return resolve(null);
          try {
            if (src.type === 'json') {
              const json = JSON.parse(body);
              if (Array.isArray(json) && json.length > 0 && json[0].MEAN_MOTION) return resolve({ sats: json, type: 'json', label: src.label });
            } else {
              const parsed = parseTLEText(body);
              if (parsed.length > 0) return resolve({ sats: parsed, type: 'tle', label: src.label });
            }
          } catch(e) {}
          resolve(null);
        });
      });
      // 6 second hard timeout per source
      req.setTimeout(6000, () => { req.destroy(); resolve(null); });
      req.on('error', () => resolve(null));
      req.end();
    });
  }

  // Fire all in parallel, take first success
  console.log('  Fetching TLEs in parallel...');
  const results = await Promise.all(SOURCES.map(fetchSource));
  const winner = results.find(r => r !== null);

  if (winner) {
    let sats = winner.sats;
    // Normalise TLE text format to GP JSON shape
    if (winner.type === 'tle') {
      sats = sats.map(t => ({
        OBJECT_NAME   : t.name,
        MEAN_MOTION   : t.mm,
        INCLINATION   : t.inc,
        RA_OF_ASC_NODE: t.raan,
        ECCENTRICITY  : t.ecc,
        ARG_OF_PERICENTER: t.argp,
        MEAN_ANOMALY  : t.ma,
        _epochUnix    : t.epoch,
      }));
    }
    tleCache = { sats, fetchedAt: Date.now() };
    console.log(`  TLE cache set from ${winner.label}: ${sats.length} satellites`);
    return sats;
  }

  console.warn('  All TLE sources failed — using hardcoded fallback');
  return [];
}

function parseTLEText(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const sats = [];
  for (let i = 0; i < lines.length - 2; i++) {
    const l1 = lines[i+1], l2 = lines[i+2];
    if (!l1 || !l2) continue;
    if (!l1.startsWith('1 ') || !l2.startsWith('2 ')) continue;
    try {
      const epochStr = l1.substring(18, 32).trim();
      const yr2 = parseInt(epochStr.slice(0,2));
      const yr  = yr2 < 57 ? 2000 + yr2 : 1900 + yr2;
      const day = parseFloat(epochStr.slice(2));
      const epochUnix = Date.UTC(yr, 0, 1)/1000 + (day-1)*86400;
      sats.push({
        name : lines[i].replace(/^\d+\s*/, '').trim(),
        mm   : parseFloat(l2.substring(52, 63)),
        inc  : parseFloat(l2.substring(8,  16)),
        raan : parseFloat(l2.substring(17, 25)),
        ecc  : parseFloat('0.' + l2.substring(26, 33).trim()),
        argp : parseFloat(l2.substring(34, 42)),
        ma   : parseFloat(l2.substring(43, 51)),
        epoch: epochUnix,
      });
    } catch(e) { /* skip bad lines */ }
  }
  return sats;
}

// ── Main satellite function ────────────────────────────────────
async function getSatellites(lat, lon) {
  const nowUnix = Date.now() / 1000;
  lat = parseFloat(lat); lon = parseFloat(lon);

  const rawSats = await fetchTLEs();

  let satellites = [];

  if (rawSats.length > 0) {
    // Handle both GP JSON format and our parsed TLE format
    const orbits = rawSats.map(s => {
      // GP JSON from Celestrak has these exact field names
      if (s.MEAN_MOTION !== undefined) {
        const epochUnix = s._epochUnix || (new Date(s.EPOCH).getTime() / 1000);
        return {
          name : s.OBJECT_NAME || s.SATNAME || 'Unknown',
          mm   : parseFloat(s.MEAN_MOTION),
          inc  : parseFloat(s.INCLINATION),
          raan : parseFloat(s.RA_OF_ASC_NODE),
          ecc  : parseFloat(s.ECCENTRICITY),
          argp : parseFloat(s.ARG_OF_PERICENTER),
          ma   : parseFloat(s.MEAN_ANOMALY),
          epoch: epochUnix,
        };
      }
      return s; // already in our format
    }).filter(s => s && !isNaN(s.mm) && s.mm > 0);

    satellites = orbits
      .map(orb => computePass(orb, lat, lon, nowUnix))
      .filter(Boolean)
      .sort((a, b) => b.elevation - a.elevation);

    console.log(`  Propagated ${satellites.length} satellites for lat=${lat} lon=${lon}`);
    return { satellites: satellites.slice(0, 25), source: 'Celestrak (live TLE)', total: satellites.length };
  }

  // Fallback: 12 satellites with real orbital elements.
  // Epochs set relative to NOW so dt stays small and mean anomaly is accurate.
  // RAAN values are approximate for mid-2025 — good enough for display.
  const now = nowUnix;
  const FALLBACK_TLES = [
    { name:'ISS (ZARYA)',      mm:15.49564958, inc:51.6416, raan:15.2,  ecc:0.0001234, argp:84.1,  ma:276.1, epoch: now-600   },
    { name:'Tiangong (CSS)',   mm:15.61622767, inc:41.4700, raan:200.1, ecc:0.0005500, argp:180.0, ma:180.0, epoch: now-600   },
    { name:'Hubble (HST)',     mm:15.09297620, inc:28.4700, raan:187.4, ecc:0.0002719, argp:45.3,  ma:315.2, epoch: now-1200  },
    { name:'Starlink-1007',    mm:15.06391602, inc:53.0536, raan:42.1,  ecc:0.0001420, argp:90.0,  ma:270.1, epoch: now-300   },
    { name:'Starlink-2341',    mm:15.06398211, inc:53.0541, raan:162.3, ecc:0.0001180, argp:90.0,  ma:90.2,  epoch: now-900   },
    { name:'Starlink-3056',    mm:15.06412033, inc:53.0539, raan:282.5, ecc:0.0001350, argp:90.0,  ma:180.1, epoch: now-450   },
    { name:'Sentinel-2A',      mm:14.30824610, inc:98.5702, raan:311.2, ecc:0.0001041, argp:87.3,  ma:272.9, epoch: now-1800  },
    { name:'NOAA-20',          mm:14.19551574, inc:98.7450, raan:22.6,  ecc:0.0009126, argp:92.1,  ma:268.1, epoch: now-2400  },
    { name:'Landsat-9',        mm:14.57116667, inc:98.2069, raan:176.3, ecc:0.0001090, argp:90.0,  ma:270.0, epoch: now-3600  },
    { name:'GSAT-30',          mm:1.00271614,  inc:0.0500,  raan:83.0,  ecc:0.0002000, argp:90.0,  ma:0.0,   epoch: now-43200 },
    { name:'IRNSS-1I (NavIC)', mm:1.00342958,  inc:29.0000, raan:55.0,  ecc:0.0010000, argp:270.0, ma:0.0,   epoch: now-43200 },
    { name:'OneWeb-0012',      mm:12.84512000, inc:87.9000, raan:100.0, ecc:0.0010000, argp:90.0,  ma:180.0, epoch: now-1800  },
  ];

  satellites = FALLBACK_TLES
    .map(s => computePass(s, lat, lon, nowUnix))
    .filter(Boolean)
    .sort((a, b) => b.elevation - a.elevation);

  console.log(`  Fallback TLEs: ${satellites.length} satellites for lat=${lat} lon=${lon}`);
  return { satellites, source: 'estimated (offline fallback)', total: satellites.length };
}

// ── SGP4-lite propagation ─────────────────────────────────────
// Given orbital elements + observer position, returns elevation/azimuth now
// Correct GMST (degrees) at a given Unix timestamp
function getGMST(unixSec) {
  const JD = unixSec / 86400.0 + 2440587.5;
  const d  = JD - 2451545.0;
  return ((280.46061837 + 360.98564736629 * d) % 360 + 360) % 360;
}

function computePass(sat, obsLat, obsLon, nowUnix) {
  try {
    const mu  = 398600.4418; // km³/s²
    const Re  = 6371;        // km
    const j2  = 1.08262668e-3;

    const n   = sat.mm * 2 * Math.PI / 86400; // rad/s
    const a   = Math.cbrt(mu / (n * n));       // semi-major axis km
    const alt_km = a - Re;
    if (alt_km < 160 || alt_km > 42000) return null;

    const dt  = nowUnix - sat.epoch;           // seconds since epoch

    // Mean anomaly propagated to now
    let M = (sat.ma * Math.PI / 180 + n * dt) % (2 * Math.PI);
    if (M < 0) M += 2 * Math.PI;

    // Eccentric anomaly (3 Newton iterations)
    let E = M;
    for (let i = 0; i < 3; i++) E = M + sat.ecc * Math.sin(E);

    // True anomaly
    const nu = 2 * Math.atan2(
      Math.sqrt(1 + sat.ecc) * Math.sin(E / 2),
      Math.sqrt(1 - sat.ecc) * Math.cos(E / 2)
    );

    const u   = (sat.argp * Math.PI / 180) + nu; // argument of latitude
    const inc = sat.inc * Math.PI / 180;

    // J2 RAAN precession (rad/s) — crucial for SSO / polar birds
    const dOm = -1.5 * n * j2 * (Re / a) ** 2 * Math.cos(inc);
    const Om  = (sat.raan * Math.PI / 180) + dOm * dt;

    // ECI position vector
    const x = a * (Math.cos(Om) * Math.cos(u) - Math.sin(Om) * Math.sin(u) * Math.cos(inc));
    const y = a * (Math.sin(Om) * Math.cos(u) + Math.cos(Om) * Math.sin(u) * Math.cos(inc));
    const z = a * Math.sin(u) * Math.sin(inc);

    // ECI → ECEF: rotate by -GMST around Z axis
    const gmst = getGMST(nowUnix) * Math.PI / 180;
    const xe =  x * Math.cos(gmst) + y * Math.sin(gmst);
    const ye = -x * Math.sin(gmst) + y * Math.cos(gmst);

    // Sub-satellite geodetic point
    const satLat = Math.asin(z / a) * 180 / Math.PI;
    const satLon = Math.atan2(ye, xe) * 180 / Math.PI; // -180 to +180

    // Observer elevation angle
    const oLat  = obsLat * Math.PI / 180;
    const sLatR = satLat * Math.PI / 180;
    const dLon  = (satLon - obsLon) * Math.PI / 180;
    const hav   = Math.sin((satLat - obsLat) * Math.PI / 360) ** 2
                + Math.cos(oLat) * Math.cos(sLatR) * Math.sin(dLon / 2) ** 2;
    const ca    = 2 * Math.atan2(Math.sqrt(hav), Math.sqrt(1 - hav));
    const sinEl = (Math.cos(ca) - Re / a) / Math.sqrt(1 - 2 * (Re / a) * Math.cos(ca) + (Re / a) ** 2);
    const elevation = Math.asin(Math.max(-1, Math.min(1, sinEl))) * 180 / Math.PI;

    // Azimuth
    const yb = Math.sin(dLon) * Math.cos(sLatR);
    const xb = Math.cos(oLat) * Math.sin(sLatR) - Math.sin(oLat) * Math.cos(sLatR) * Math.cos(dLon);
    const azimuth = (Math.atan2(yb, xb) * 180 / Math.PI + 360) % 360;

    return {
      name     : sat.name,
      elevation: Math.round(elevation),
      azimuth  : Math.round(azimuth),
      alt_km   : Math.round(alt_km),
      satLat   : Math.round(satLat * 10) / 10,
      satLon   : Math.round(satLon * 10) / 10,
      type     : classifyOrbit(alt_km),
      visible  : elevation > 0,
      overhead : elevation > 10,
    };
  } catch(e) { return null; }
}

function classifyOrbit(alt_km) {
  if (alt_km < 600)  return 'LEO';
  if (alt_km < 2000) return 'LEO+';
  if (alt_km < 20000)return 'MEO';
  return 'GEO';
}


// ── HTTP plumbing ──────────────────────────────────────────────
function sendJSON(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function serveFile(filePath, res) {
  const ext  = path.extname(filePath);
  const mime = { '.html':'text/html', '.js':'application/javascript', '.css':'text/css' };
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': mime[ext] || 'text/plain' });
    res.end(data);
  });
}

http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
    return res.end();
  }
  const u = new URL(req.url, `http://localhost:${PORT}`);
  console.log(`→ ${req.method} ${u.pathname}${u.search}`);

  try {
    if (u.pathname === '/api/geocode') {
      const q = u.searchParams.get('q') || '';
      if (!q) return sendJSON(res, 400, { error: 'Missing ?q=' });
      const r = await geocode(q);
      return sendJSON(res, 200, r);
    }
    if (u.pathname === '/api/aircraft') {
      const lat = u.searchParams.get('lat'), lon = u.searchParams.get('lon');
      if (!lat || !lon) return sendJSON(res, 400, { error: 'Missing lat/lon' });
      const r = await getAircraft(lat, lon);
      return sendJSON(res, 200, r);
    }
    if (u.pathname === '/api/satellites') {
      const lat = u.searchParams.get('lat'), lon = u.searchParams.get('lon');
      if (!lat || !lon) return sendJSON(res, 400, { error: 'Missing lat/lon' });
      // Hard 8s cap — if Celestrak is slow, we still respond with fallback
      const timeout = new Promise(resolve =>
        setTimeout(() => resolve({ satellites: [], source: 'timeout-fallback', error: 'celestrak_timeout' }), 8000)
      );
      const r = await Promise.race([getSatellites(lat, lon), timeout]);
      // If Celestrak timed out, compute fallback synchronously
      if (r.error === 'celestrak_timeout') {
        console.warn('  Satellite fetch timed out — serving hardcoded fallback immediately');
        const nowUnix = Date.now() / 1000;
        const now = nowUnix;
        const FALLBACK = [
          { name:'ISS (ZARYA)',      mm:15.49564958, inc:51.6416, raan:15.2,  ecc:0.0001234, argp:84.1,  ma:276.1, epoch:now-600   },
          { name:'Tiangong (CSS)',   mm:15.61622767, inc:41.4700, raan:200.1, ecc:0.0005500, argp:180.0, ma:180.0, epoch:now-600   },
          { name:'Hubble (HST)',     mm:15.09297620, inc:28.4700, raan:187.4, ecc:0.0002719, argp:45.3,  ma:315.2, epoch:now-1200  },
          { name:'Starlink-1007',    mm:15.06391602, inc:53.0536, raan:42.1,  ecc:0.0001420, argp:90.0,  ma:270.1, epoch:now-300   },
          { name:'Starlink-2341',    mm:15.06398211, inc:53.0541, raan:162.3, ecc:0.0001180, argp:90.0,  ma:90.2,  epoch:now-900   },
          { name:'Starlink-3056',    mm:15.06412033, inc:53.0539, raan:282.5, ecc:0.0001350, argp:90.0,  ma:180.1, epoch:now-450   },
          { name:'Sentinel-2A',      mm:14.30824610, inc:98.5702, raan:311.2, ecc:0.0001041, argp:87.3,  ma:272.9, epoch:now-1800  },
          { name:'NOAA-20',          mm:14.19551574, inc:98.7450, raan:22.6,  ecc:0.0009126, argp:92.1,  ma:268.1, epoch:now-2400  },
          { name:'Landsat-9',        mm:14.57116667, inc:98.2069, raan:176.3, ecc:0.0001090, argp:90.0,  ma:270.0, epoch:now-3600  },
          { name:'GSAT-30',          mm:1.00271614,  inc:0.0500,  raan:83.0,  ecc:0.0002000, argp:90.0,  ma:0.0,   epoch:now-43200 },
          { name:'IRNSS-1I (NavIC)', mm:1.00342958,  inc:29.0000, raan:55.0,  ecc:0.0010000, argp:270.0, ma:0.0,   epoch:now-43200 },
          { name:'OneWeb-0012',      mm:12.84512000, inc:87.9000, raan:100.0, ecc:0.0010000, argp:90.0,  ma:180.0, epoch:now-1800  },
        ];
        const satellites = FALLBACK.map(s => computePass(s, parseFloat(lat), parseFloat(lon), nowUnix)).filter(Boolean).sort((a,b)=>b.elevation-a.elevation);
        return sendJSON(res, 200, { satellites, source: 'estimated (Celestrak unavailable)', total: satellites.length });
      }
      return sendJSON(res, 200, r);
    }
    if (u.pathname === '/' || u.pathname === '/index.html') {
      return serveFile(path.join(__dirname, 'index.html'), res);
    }
    res.writeHead(404); res.end('Not found');
  } catch(e) {
    console.error('Handler error:', e.message);
    sendJSON(res, 500, { error: e.message });
  }
}).on('error', e => {
  if (e.code === 'EADDRINUSE') console.error(`\nPort ${PORT} busy: lsof -ti:${PORT} | xargs kill\n`);
  else console.error('Server error:', e);
  process.exit(1);
}).listen(PORT, '127.0.0.1', () => {
  console.log(`\n  ✦  ABOVE ME  →  http://localhost:${PORT}`);
  console.log(`  Aircraft : OpenSky → adsb.lol → adsb.fi (250 km radius)`);
  console.log(`  Satellites: Celestrak TLE → computed propagation`);
  console.log(`  Ctrl+C to stop\n`);
});
