const bcrypt = require('bcryptjs'); 
const express = require('express');
const session = require('express-session');
const flash = require('connect-flash');
const bodyParser = require('body-parser');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const xlsx = require('xlsx');
const cron = require('node-cron');
const nodemailer = require('nodemailer');
const { MongoClient, ObjectId } = require('mongodb-legacy');
const {
    validateCompareRequest,
    flatten4WingsEntries,
    summarizePeriod,
    comparePeriods
} = require('./comparisonUtils');

const app = express();
const PORT = process.env.PORT || 3000;
const dbname = 'fisheries';

//setup for api
const API = "https://gateway.api.globalfishingwatch.org/v3";
const GFW_TOKEN = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImtpZEtleSJ9.eyJkYXRhIjp7Im5hbWUiOiJmaXNoZXJpZXMiLCJ1c2VySWQiOjc0NDExLCJhcHBsaWNhdGlvbk5hbWUiOiJmaXNoZXJpZXMiLCJpZCI6MTcyODQsInR5cGUiOiJ1c2VyLWFwcGxpY2F0aW9uIn0sImlhdCI6MTc5NDQxMzM5MSwiZXhwIjoyMTA5NzczMzkxLCJhdWQiOiJnZnciLCJpc3MiOiJnZncifQ.TAEx7UNieBPrzupRKklf7Uv_sNOTj9JpUPLm5yZM2Vy6HjBiALmxUTceXrGBJF3kzDdI8Pk5HS-l8wChsQ5ySK0hV9LM5ymXZPtASuoBp_d3Du0oAZzGN8M2kyLfWmjOaEVBXRlgAl_psNqfZTGBhritICEciS_0K-J1RfRiDuvn-aiPSxJvCRWKyjcC9FiBJgs0t_E3KYWaGf_tbVsGjGaucDER0qmIfEAR48VKVmiIUhUuwu90i_fG5q5NKdKqnVrK-agHB-nKRlRCyAh8By4i6pHwY3rm7HGkwJniSymQitGZcXo7nt7mhqeWEGPiDAe6cE2mBzsc6dmIF-Fl5cEz156mNdVWgAu9jO4RiVddddB84FBC54ZxASsWKohKcEtCgdW26LaS1Lzb22a3kodjvJjmrNx5SmkWEjiP8pmbZ1StXy3z6P7W01jsLO_gip1AN2K_Tyi5lqN7xhDwSDtqDHNAmVgOdZHbuWVKfBMXk2NkB8dbnXiCXYEqeNjt";

const VESSEL_DATASET = "public-global-vessel-identity:latest";
const FISHING_EFFORT_DATASET = "public-global-fishing-effort:latest";
const FISHING_EVENTS_DATASET = "public-global-fishing-events:latest";

let events = [];
let currentRequest = 0;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'view'));
app.use(express.static(path.join(__dirname, 'public')));

app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(session({
    secret: 'fisheries-secret-key',
    resave: false,
    saveUninitialized: false
}));
app.use(flash());
app.use((req, res, next) => {
    res.locals.error_msg = req.flash('error_msg')[0];
    res.locals.success_msg = req.flash('success_msg')[0];
    next();
});

const client = new MongoClient('mongodb://localhost:27017');
let db;

//api route for vessel search
app.get('/api/vessels/search', async (req, res) => {
    //checks if the user is logged in
    if (!req.session.loggedin) {
        return res.status(401).json({ error: 'Please log in.' });
    }

    //checks if the user is searching for a string
    const query = typeof req.query.query === 'string'
        ? req.query.query.trim()
        : '';

    if (!query) {
        return res.status(400).json({ error: 'A search query is required.' });
    }

    //looks for a token stored as locan env variable
    const token = process.env.GFW_API_TOKEN || GFW_TOKEN;
    if (!token) {
        return res.status(500).json({ error: 'GFW API token is not configured.' });
    }

    //creates search request
    const params = new URLSearchParams({
        query,
        'datasets[0]': VESSEL_DATASET
    });

    //the actual request to the GFW API
    try {
        const response = await fetch(`${API}/vessels/search?${params}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        const data = await response.json();

        if (!response.ok) {
            console.error('GFW API request failed:', response.status, data);
            return res.status(response.status).json({ error: 'Vessel search failed.' });
        }

        res.json(data);
    } catch (err) {
        console.error('Could not reach GFW API:', err);
        res.status(502).json({ error: 'Could not reach the vessel API.' });
    }
});

// Read the API response and keep the validation details if a request fails
async function readGfwResponse(response, label) {
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = null; }
    if (!response.ok) {
        console.warn(`[GFW ${label}] HTTP ${response.status}: ${raw.slice(0, 4000)}`);
        throw Object.assign(new Error(`Global Fishing Watch ${label} failed (${response.status}).`), { status: response.status });
    }
    if (!data) throw new Error(`Invalid JSON from ${label}.`);
    return data;
}

// Retry temporary rate limits before reading the response
// Stop the retry delay as soon as the user cancels
function waitForGfwRetry(ms, signal) {
    return require('node:timers/promises').setTimeout(ms, undefined, { signal });
}

async function gfwRequest(url, options, label) {
    for (let attempt = 0; attempt < 4; attempt++) {
        options.signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(25000);
        const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        const response = await fetch(url, { ...options, signal });
        if (response.status !== 429 || attempt === 3) return readGfwResponse(response, label);
        const retry = Number(response.headers.get('Retry-After'));
        await waitForGfwRetry(Math.max(1000, Math.min(60000, retry * 1000 || 2000 * (attempt + 1))), options.signal);
    }
}

// Search vessel identities using the API's own page token
async function searchGfwIdentities(query, token, signal) {
    const rows = [];
    const seen = new Set();
    let since;
    do {
        const params = new URLSearchParams({ query, 'datasets[0]': VESSEL_DATASET, limit: '50' });
        if (since) params.set('since', since);
        const data = await gfwRequest(`${API}/vessels/search?${params}`, { headers: { Authorization: `Bearer ${token}` }, signal }, 'identity search');
        if (!Array.isArray(data.entries)) throw new Error('Unexpected vessel search response.');
        rows.push(...data.entries);
        if (!data.entries.length || (data.total != null && rows.length >= Number(data.total))) break;
        since = data.since;
        if (!since) {
            if (data.total != null && rows.length < Number(data.total)) throw new Error('Vessel search returned no next page token.');
            break;
        }
        if (seen.has(since)) throw new Error('Vessel search repeated a page token.');
        seen.add(since);
    } while (since);
    return rows;
}

// Look up all available fishing events for the matching AIS vessel IDs
app.get('/api/vessels/events', async (req, res) => {
    if (!req.session.loggedin) return res.status(401).json({ error: 'Please log in.' });
    const query = typeof req.query.query === 'string' ? req.query.query.trim() : '';
    if (query.length < 3) return res.status(400).json({ error: 'Enter at least three characters.' });
    const token = process.env.GFW_API_TOKEN || GFW_TOKEN;
    if (!token) return res.status(500).json({ error: 'GFW API token is not configured.' });
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const streaming = req.query.stream === '1';
    let closed = false;
    // Stop upstream requests when the browser cancels its search
    const controller = new AbortController();
    res.on('close', () => { closed = true; controller.abort(); });
    // Send results as they arrive instead of waiting for the entire history
    const send = data => { if (streaming && !closed) res.write(JSON.stringify(data) + '\n'); };
    try {
        const entries = await searchGfwIdentities(query, token, controller.signal);
        if (closed) return;
        // Use the AIS IDs as returned instead of assuming every ID is a standard UUID
        const ids = [...new Set(entries.flatMap(entry => [entry.selfReportedInfo].flat().filter(Boolean).map(info => info.id)).filter(id => typeof id === 'string' && id.trim()))];
        console.log(`[Manual search] ${entries.length} identities, ${ids.length} AIS vessel IDs`);
        if (streaming) {
            res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            res.flushHeaders();
            send({ entries });
        }
        const events = new Map();
        let failed = 0;
        // Use POST like the existing area search and follow every event page
        async function collectEvents(vessels) {
            let offset = 0;
            const seenPages = new Set();
            while (!closed) {
                const params = new URLSearchParams({ limit: '100', offset: String(offset) });
                const data = await gfwRequest(`${API}/events?${params}`, {
                    method: 'POST', headers,
                    signal: controller.signal,
                    body: JSON.stringify({ datasets: [FISHING_EVENTS_DATASET], vessels })
                }, 'vessel events');
                if (!Array.isArray(data.entries)) throw new Error('Unexpected event response.');
                // Stop if the API sends the same page again
                const keys = data.entries.map(event => event.id || JSON.stringify([event.vessel?.id, event.start, event.end, event.position]));
                const pageKey = JSON.stringify(keys);
                if (keys.length && seenPages.has(pageKey)) throw new Error('API repeated an event page.');
                seenPages.add(pageKey);
                const fresh = [];
                data.entries.forEach((event, index) => {
                    if (!events.has(keys[index])) fresh.push(event);
                    events.set(keys[index], event);
                });
                send({ vesselEvents: fresh, collected: events.size });
                console.log(`[Manual search] Offset ${offset}: ${data.entries.length} events, ${events.size} unique so far`);
                if (!data.entries.length || (data.total != null && offset + data.entries.length >= Number(data.total))) break;
                const next = Number(data.nextOffset);
                if (next > offset) offset = next;
                else if (data.total != null && offset + data.entries.length < Number(data.total)) offset += data.entries.length;
                else break;
            }
        }
        for (let i = 0; i < ids.length && !closed; i += 10) {
            const batch = ids.slice(i, i + 10);
            try { await collectEvents(batch); }
            catch (error) {
                if (closed) return;
                // Try smaller requests when one ID causes a whole batch to fail
                if (error.status === 422 && batch.length > 1) {
                    for (const id of batch) {
                        if (closed) break;
                        try { await collectEvents([id]); }
                        catch (err) { if (closed) return; failed++; console.warn('[Manual search] Vessel event lookup failed:', id, err.message); }
                    }
                } else { failed += batch.length; console.warn('[Manual search]', error.message); }
                if ([401, 403, 429].includes(error.status)) { failed += ids.length - i - batch.length; break; }
            }
        }
        console.log(`[Manual search] ${events.size} unique events; ${failed} vessel lookups failed`);
        if (closed) return;
        if (streaming) { send({ done: true, failedEventLookups: failed }); res.end(); }
        else res.json({ entries, vesselEvents: [...events.values()], failedEventLookups: failed });
    } catch (error) {
        if (closed) return;
        console.error('Vessel identity search failed:', error.message);
        if (res.headersSent) { send({ error: error.message }); res.end(); }
        else res.status(502).json({ error: 'Could not load vessel identities. See server terminal.' });
    }
});

// Stream fishing events for the chosen area and keep the grid report for custom dates
app.post('/api/4wings/area', async (req, res) => {
    if (!req.session.loggedin) return res.status(401).json({ error: 'Please log in.' });
    const token = process.env.GFW_API_TOKEN || GFW_TOKEN;
    if (!token) return res.status(500).json({ error: 'GFW API token is not configured.' });
    const { minLat, minLng, maxLat, maxLng, startDate, endDate, resolution = 'LOW', allDates = false } = req.body;
    const bounds = [minLat, minLng, maxLat, maxLng];
    if (!bounds.every(Number.isFinite) || minLat < -90 || maxLat > 90 || minLng < -180 || maxLng > 180 || minLat >= maxLat || minLng >= maxLng) return res.status(400).json({error: 'Enter valid area coordinates.'});
    if (!allDates && (!/^\d{4}-\d{2}-\d{2}$/.test(startDate || '') || !/^\d{4}-\d{2}-\d{2}$/.test(endDate || '') || startDate >= endDate)) return res.status(400).json({error: 'Choose a valid date range.'});
    if (!['LOW', 'HIGH'].includes(resolution)) return res.status(400).json({error: 'Invalid grid resolution.'});
    const controller = new AbortController();
    const signal = controller.signal;
    res.on('close', () => controller.abort());
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const geojson = {type: 'Polygon', coordinates: [[[minLng,minLat],[maxLng,minLat],[maxLng,maxLat],[minLng,maxLat],[minLng,minLat]]]};
    const streaming = req.query.stream === '1';
    const send = data => { if (streaming && !signal.aborted) res.write(JSON.stringify(data) + '\n'); };
    const identityCache = new Map();
    const events = new Map();
    const allIdentities = new Set();
    let report = {entries: []};
    let enrichment = Promise.resolve();
    // Look up missing gear details once per vessel rather than once per event
    async function enrich(vesselEvents) {
        // Look up vessel identities for gear details that are missing from the events
        const ids = [...new Set(vesselEvents.map(event => event.vessel?.id).filter(Boolean))].filter(id => !identityCache.has(id));
        const vesselIdentities = [...new Set(vesselEvents.map(event => identityCache.get(event.vessel?.id)).filter(Boolean))];
        const headers = { Authorization: `Bearer ${token}` };
        for (let i = 0; i < ids.length; i += 10) {
            signal.throwIfAborted();
            const batch = ids.slice(i, i + 10);
            const params = new URLSearchParams({ 'datasets[0]': VESSEL_DATASET });
            batch.forEach((id, j) => params.set(`ids[${j}]`, id));
            try {
                const payload = await gfwRequest(`${API}/vessels?${params}`, { headers, signal }, 'area bulk identity');
                vesselIdentities.push(...(payload.entries || []));
            } catch (error) { console.warn('[Area gear]', error.message); }
        }
        // Use the singular dataset parameter for individual vessel lookups
        const found = new Set(vesselIdentities.flatMap(entry => [entry.selfReportedInfo].flat().filter(Boolean).map(info => info.id)));
        for (const id of ids.filter(id => !found.has(id))) {
            signal.throwIfAborted();
            try {
                const params = new URLSearchParams({ dataset: VESSEL_DATASET });
                const payload = await gfwRequest(`${API}/vessels/${encodeURIComponent(id)}?${params}`, { headers, signal }, 'area single identity');
                vesselIdentities.push(payload);
                identityCache.set(id, payload);
                found.add(id);
            } catch (error) { console.warn('[Area gear]', error.message); }
        }
        // Use the known working identity search as a fallback for unmatched MMSIs
        const matchedMmsis = new Set(vesselIdentities.flatMap(entry => [entry.selfReportedInfo, entry.registryInfo].flat().filter(Boolean).map(info => String(info.ssvid || ''))));
        const mmsis = [...new Set(vesselEvents.map(event => String(event.vessel?.ssvid || '')).filter(mmsi => /^\d{9}$/.test(mmsi) && !matchedMmsis.has(mmsi)))];
        for (const mmsi of mmsis) {
            signal.throwIfAborted();
            try {
                const matches = await searchGfwIdentities(mmsi, token, signal);
                vesselIdentities.push(...matches.filter(entry => [entry.selfReportedInfo, entry.registryInfo].flat().filter(Boolean).some(info => String(info.ssvid) === mmsi)));
            } catch (error) { console.warn('[Area gear] MMSI lookup:', error.message); }
        }
        for (const entry of vesselIdentities) {
            for (const info of [entry.selfReportedInfo, entry.registryInfo].flat().filter(Boolean)) {
                if (info.id) identityCache.set(info.id, entry);
            }
            allIdentities.add(entry);
        }
        for (const id of ids) if (!identityCache.has(id)) identityCache.set(id, null);
        return vesselIdentities;
    }
    try {
        if (streaming) {
            res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            res.flushHeaders();
        }
        // Keep the browser informed even during a slow identity lookup
        const heartbeat = setInterval(() => send({heartbeat: true}), 10000);
        try {
            // Keep the original grid report when the user chooses a specific date range
            if (!allDates) {
                const params = new URLSearchParams({'spatial-resolution': resolution, 'temporal-resolution': 'DAILY', 'group-by': 'FLAGANDGEARTYPE', 'datasets[0]': FISHING_EFFORT_DATASET, 'date-range': `${startDate},${endDate}`, format: 'JSON'});
                try {
                    report = await gfwRequest(`${API}/4wings/report?${params}`, {method: 'POST', headers, signal, body: JSON.stringify({geojson})}, 'area grid');
                    send({entries: report.entries || []});
                } catch (error) { signal.throwIfAborted(); send({warning: 'Grid report unavailable; continuing with fishing events.'}); }
            }
            // Leave dates out for all history and follow the API's next offset
            const body = {datasets: [FISHING_EVENTS_DATASET], geometry: geojson, ...(allDates ? {} : {startDate, endDate})};
            let offset = 0;
            const seenPages = new Set();
            while (!signal.aborted) {
                const params = new URLSearchParams({limit: '100', offset: String(offset)});
                const data = await gfwRequest(`${API}/events?${params}`, {method: 'POST', headers, signal, body: JSON.stringify(body)}, 'area events');
                if (!Array.isArray(data.entries)) throw new Error('Unexpected area event response.');
                const keys = data.entries.map(event => event.id || JSON.stringify([event.vessel?.id,event.start,event.end,event.position]));
                const pageKey = JSON.stringify(keys);
                if (keys.length && seenPages.has(pageKey)) throw new Error('API repeated an area event page.');
                seenPages.add(pageKey);
                const fresh = data.entries.filter((event,i) => { if (events.has(keys[i])) return false; events.set(keys[i],event); return true; });
                // Send events immediately and look up gear separately so the next page can load
                if (fresh.length) {
                    send({vesselEvents: fresh, collected: events.size, total: data.total});
                    enrichment = enrichment.then(async () => {
                        if (signal.aborted) return;
                        const vesselIdentities = await enrich(fresh);
                        send({vesselEvents: fresh, vesselIdentities, collected: events.size, total: data.total});
                    }).catch(error => { if (!signal.aborted) console.warn('[Area gear]', error.message); });
                }
                console.log(`[Area search] Offset ${offset}: ${keys.length} events, ${events.size} unique collected; total=${data.total}, nextOffset=${data.nextOffset}`);
                // Try the next offset after a full page even if pagination metadata is missing or capped
                if (!keys.length) break;
                const next = Number(data.nextOffset);
                const total = data.total == null ? NaN : Number(data.total);
                if (next > offset) offset = next;
                else if (keys.length >= 100 || (Number.isFinite(total) && offset + keys.length < total)) offset += keys.length;
                else break;
            }
            // Finish filling in gear details before closing the search
            await enrichment;
            if (signal.aborted) return;
            if (streaming) { send({done: true, collected: events.size}); res.end(); }
            else res.json({...report, vesselEvents: [...events.values()], vesselIdentities: [...allIdentities]});
        } finally { clearInterval(heartbeat); }
    } catch (error) {
        if (signal.aborted) return;
        console.warn('[Area search]', error.message);
        if (res.headersSent) { send({error: error.message}); res.end(); }
        else res.status(502).json({error: error.message});
    }
});

async function fetch4WingsComparisonPeriod({ token, geojson, startDate, endDate, resolution, temporalResolution }) {
    const params = new URLSearchParams({
        'spatial-resolution': resolution,
        'temporal-resolution': temporalResolution,
        'group-by': 'FLAGANDGEARTYPE',
        'datasets[0]': FISHING_EFFORT_DATASET,
        'date-range': `${startDate},${endDate}`,
        format: 'JSON'
    });

    async function requestReportWithRetry() {
        for (let attempt = 0; attempt < 2; attempt++) {
            const res = await fetch(`${API}/4wings/report?${params}`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ geojson })
            });
            const data = await res.json();
            if (res.status === 429 && attempt === 0) {
                await new Promise(resolve => setTimeout(resolve, 1500));
                continue;
            }
            return { res, data };
        }
    }

    const [{ res: reportRes, data }, eventsRes] = await Promise.all([
        requestReportWithRetry(),
        fetch(`${API}/events?limit=100&offset=0`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                datasets: [FISHING_EVENTS_DATASET],
                startDate,
                endDate,
                geometry: geojson
            })
        })
    ]);

    const eventsData = eventsRes.ok ? await eventsRes.json() : { entries: [] };

    if (!reportRes.ok) {
        const gfwDetail =
            data?.messages?.[0]?.detail ||
            data?.message ||
            data?.error ||
            `HTTP ${reportRes.status}`;
        const error = new Error(`GFW API (${reportRes.status}): ${gfwDetail}`);
        error.status = reportRes.status;
        error.details = data;
        throw error;
    }

    return {
        reportData: data,
        vesselEvents: eventsData.entries || []
    };
}

app.post('/api/4wings/compare', async (req, res) => {
    if (!req.session.loggedin) {
        return res.status(401).json({ error: 'Please log in.' });
    }

    const token = process.env.GFW_API_TOKEN || GFW_TOKEN;
    if (!token) {
        return res.status(500).json({ error: 'GFW API token is not configured.' });
    }

    const validation = validateCompareRequest(req.body);
    if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
    }

    const {
        minLat, minLng, maxLat, maxLng,
        periodAStart, periodAEnd, periodBStart, periodBEnd,
        daysA, daysB, resolution, timeframe
    } = validation.value;

    const geojson = {
        type: 'Polygon',
        coordinates: [[
            [minLng, minLat],
            [maxLng, minLat],
            [maxLng, maxLat],
            [minLng, maxLat],
            [minLng, minLat]
        ]]
    };

    try {
        const resultA = await fetch4WingsComparisonPeriod({
            token,
            geojson,
            startDate: periodAStart,
            endDate: periodAEnd,
            resolution,
            temporalResolution: daysA > 62 ? 'MONTHLY' : 'DAILY'
        });

        const resultB = await fetch4WingsComparisonPeriod({
            token,
            geojson,
            startDate: periodBStart,
            endDate: periodBEnd,
            resolution,
            temporalResolution: daysB > 62 ? 'MONTHLY' : 'DAILY'
        });

        const recordsA = flatten4WingsEntries(resultA.reportData);
        const recordsB = flatten4WingsEntries(resultB.reportData);
        const summaryA = summarizePeriod(recordsA, resultA.vesselEvents);
        const summaryB = summarizePeriod(recordsB, resultB.vesselEvents);
        const comparison = comparePeriods(summaryA, summaryB);

        res.json({
            timeframe,
            resolution,
            area: { minLat, minLng, maxLat, maxLng },
            periodA: {
                startDate: periodAStart,
                endDate: periodAEnd,
                days: daysA,
                summary: summaryA,
                records: recordsA,
                vesselEvents: resultA.vesselEvents
            },
            periodB: {
                startDate: periodBStart,
                endDate: periodBEnd,
                days: daysB,
                summary: summaryB,
                records: recordsB,
                vesselEvents: resultB.vesselEvents
            },
            comparison
        });
    } catch (err) {
        if (err.status) {
            console.error('GFW 4Wings compare failed:', err.status, err.details);
            return res.status(err.status).json({ error: err.message });
        }
        console.error('Could not reach GFW API for comparison:', err);
        res.status(502).json({ error: 'Could not reach the GFW API for comparison.' });
    }
});


client.connect()
    .then(() => {
        db = client.db(dbname);
        console.log(`Connected to database: ${dbname}`);
    })
    .catch(err => console.error(err));

app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});


app.get('/', async (req, res) => {
  //if (!req.session.loggedin) return res.redirect('/');
  res.render('pages/index', { page: 'index', user: req.session.currentuser });
});
app.get('/signUp', async (req, res) => {
    res.render('pages/signup', { page: 'signup', user: req.session.currentuser });
});
app.get('/dashboard', async (req, res) => {
    if (!req.session.loggedin) return res.redirect('/');
    try {
        const users = await db.collection('users').find().toArray();
        res.render('pages/dashboard', { page: 'dashboard', user: req.session.currentuser, users });
    } catch (err) {
        console.error("❌ Error fetching users:", err);
        res.redirect('/');
    }
});


app.post('/login', async (req, res) => {
    if (!db) return res.status(503).send("Database connecting...");
    const { username, password } = req.body;
    try {
        const user = await db.collection('users').findOne({ "login.username": username });
        if (user && await bcrypt.compare(password, user.login.password)) {
            req.session.loggedin = true;
            req.session.currentuser = username;
            return res.redirect('/dashboard');
        }
        req.flash('error_msg', 'Invalid credentials');
        res.redirect('/');
    } catch (err) { res.redirect('/'); }
});

app.get('/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

app.post('/signUp', async (req, res) => {
    const { email, uname, psw } = req.body;
    try {
        const existingUser = await db.collection('users').findOne({ "login.username": uname });
        if (existingUser) {
            req.flash('error_msg', 'User already exists.');
            return res.redirect('/signUp');
        }
        const hash = await bcrypt.hash(psw, 10);
        await db.collection('users').insertOne({
            email,
            login: { username: uname, password: hash },
            created: new Date().toISOString().slice(0, 19)
        });
        req.session.loggedin = true;
        req.session.currentuser = uname;
        req.flash('success_msg', 'User created successfully.');
        res.redirect('/dashboard');
    } catch (err) {
        console.error("❌ Error creating user:", err);
        req.flash('error_msg', 'Error creating user.');
        res.redirect('/signUp');
    }
});
