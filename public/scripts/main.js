// Put the different API results into the same log format
const ActivityLog = (() => {
    // Make the API values easier to work with
    const list = value => value == null ? [] : Array.isArray(value) ? value : [value];
    const clean = value => String(value ?? '').trim();
    const normal = value => clean(value).toLowerCase().replace(/[_-]+/g, ' ');
    const missing = value => /^(?:|[-—–]+|unknown|unk|n\/a|none|null|undefined|insufficient[ _-]+data|not[ _-]+available)$/i.test(clean(value));
    const show = value => missing(value) ? '-' : clean(value);
    // Only count specific fishing gear, not general vessel classifications
    const gearTypes = new Set('TUNA_PURSE_SEINES DRIFTNETS TROLLERS SET_LONGLINES PURSE_SEINES POTS_AND_TRAPS DREDGE_FISHING SET_GILLNETS FIXED_GEAR TRAWLERS SEINERS OTHER_PURSE_SEINES OTHER_SEINES SQUID_JIGGER POLE_AND_LINE DRIFTING_LONGLINES'.split(' '));
    const validGear = value => gearTypes.has(clean(value).toUpperCase().replace(/[ -]+/g, '_'));
    const specificGear = value => [...new Set(clean(value).split(',').map(clean).filter(validGear).map(v => v.toUpperCase().replace(/[ -]+/g, '_')))].join(', ');
    // Read the vessel and gear labels that the API actually provides
    function labels(sources, keys) {
        return [...new Set(sources.flatMap(source => keys.flatMap(key => list(source?.[key]).map(v => typeof v === 'object' ? v?.name || v?.value || v?.shiptype || v?.geartype : v))).map(clean).filter(v => !missing(v)))].join(', ');
    }
    // Use real coordinates only when both values are supplied and valid
    function position(lat, lon) {
        return clean(lat) && clean(lon) && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon)) && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lon)) <= 180 ? [Number(lat), Number(lon)] : null;
    }
    // Turn vessel search results into log rows without making up activity data
    function vessels(entries) {
        return entries.flatMap(entry => {
            // Keep each AIS identity linked to the ID used by fishing events
            const ais = list(entry.selfReportedInfo);
            const identities = ais.length ? ais : list(entry.registryInfo);
            return identities.map(identity => {
                const vesselId = identity.id || entry.id;
                const registry = list(entry.registryInfo).find(info => String(info.ssvid) === String(identity.ssvid)) || {};
                const allCombined = list(entry.combinedSourcesInfo);
                const combined = allCombined.filter(info => !info.vesselId || info.vesselId === vesselId);
                if (!combined.length && identities.length === 1 && allCombined.length === 1) combined.push(allCombined[0]);
                const sources = [identity, registry, ...combined];
                const row = { source: 'Vessel search', vesselId, name: identity.shipname || registry.shipname, mmsi: identity.ssvid || registry.ssvid, imo: identity.imo && identity.imo !== '0' ? identity.imo : registry.imo, flag: identity.flag || registry.flag, type: labels(sources, ['shiptype','shiptypes','shiptypesByYear','vesselType','vesselTypes']), gear: specificGear(labels(sources, ['geartype','geartypes','geartypesByYear','gearType','registryVesselClass'])) };
                row.key = JSON.stringify([row.source, row.mmsi || row.imo || vesselId || row.name, row.flag]);
                return row;
            });
        });
    }
    // Keep actual vessel events separate from aggregate fishing grid cells
    function area(records, events, resolution, source = 'Area event') {
        if (events.length) return events.map(ev => {
            const v = ev.vessel || {};
            const hours = ev.start && ev.end ? (Date.parse(ev.end) - Date.parse(ev.start)) / 3600000 : NaN;
            const row = { source, vesselId: v.id, name: v.name, mmsi: v.ssvid, imo: v.imo, flag: v.flag, type: v.type, gear: specificGear(labels([v, ev], ['geartype', 'gearType', 'geartypes', 'gearTypes'])), date: ev.start?.slice(0,10), timestamp: ev.start, event: `${ev.type || 'fishing'} (${ev.start?.slice(0,10) || 'unknown date'})`, hours: Number.isFinite(hours) && hours >= 0 ? hours.toFixed(2) : '', position: position(ev.position?.lat, ev.position?.lon ?? ev.position?.lng) };
            row.key = JSON.stringify(['Fishing event', ev.id || [v.id || v.ssvid || v.name, ev.type, ev.start, ev.end, row.position]]);
            row.sources = [source];
            return row;
        });
        // Use grid cells when there are no individual vessel events
        return records.map(cell => ({ source: 'Area grid', name: `Grid Cell (${cell.vesselIDs ?? 'unknown'} vessels)`, flag: cell.flag, gear: specificGear(cell.geartype), date: cell.date?.slice(0,10), event: `Fishing (${cell.date || 'unknown date'})`, hours: clean(cell.hours) && Number.isFinite(Number(cell.hours)) ? Number(cell.hours).toFixed(2) : '', position: position(cell.lat, cell.lon), key: JSON.stringify(['Area grid', resolution, cell.lat, cell.lon, cell.date, cell.flag, cell.geartype, cell.hours, cell.vesselIDs]) }));
    }
    // Keep records in a map so repeat searches do not create duplicates
    class Store {
        // Start with an empty collection
        constructor() { this.records = new Map(); this.nextOrder = 0; }
        // Add new rows or update rows that already exist
        add(rows) { let added = 0; for (const row of rows) { const previous = this.records.get(row.key); if (!previous) added++; const sources = [...new Set([...(previous?.sources || (previous ? [previous.source] : [])), ...(row.sources || [row.source])])]; const addedOrder = previous?.addedOrder ?? (Number.isSafeInteger(row.addedOrder) ? row.addedOrder : this.nextOrder++); this.nextOrder = Math.max(this.nextOrder, addedOrder + 1); const merged = { ...previous, ...row, sources, addedOrder }; for (const field of ["name", "mmsi", "imo", "flag", "type", "gear"]) if (missing(row[field]) && !missing(previous?.[field])) merged[field] = previous[field]; this.records.set(row.key, merged); } return added; }
        // Remove every collected record
        clear() { this.records.clear(); this.nextOrder = 0; }
        // Match all filters before limiting the number of rows
        filter(filters = {}) {
            const contains = (value, term) => !normal(term) || normal(value).includes(normal(term));
            // Match the event start date and leave either side open when set to All
            const dateMatches = row => {
                if (!filters.fromDate && !filters.toDate) return true;
                if (!row.date || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) return false;
                return (!filters.fromDate || row.date >= filters.fromDate) && (!filters.toDate || row.date <= filters.toDate);
            };
            const matches = [...this.records.values()].filter(row => dateMatches(row) && [row.name,row.mmsi,row.imo].some(value => contains(value, filters.query)) && contains(row.flag, filters.flag) && contains(row.type, filters.type) && contains(row.gear, filters.gear) && (!filters.source || (row.sources || [row.source]).includes(filters.source)));
            // Sort the matching rows before limiting them and keep missing values at the bottom
            const field = filters.sortBy || 'date';
            const direction = filters.sortDirection === 'asc' ? 1 : -1;
            const sortValue = row => {
                if (field === 'date') return Date.parse(row.timestamp || row.date);
                if (field === 'added') return row.addedOrder;
                if (field === 'hours') return missing(row.hours) ? NaN : Number(row.hours);
                if (field === 'source') return (row.sources || [row.source]).join(' / ');
                return row[field];
            };
            const absent = value => typeof value === 'number' ? !Number.isFinite(value) : missing(value);
            matches.sort((a, b) => {
                const x = sortValue(a), y = sortValue(b);
                if (absent(x) !== absent(y)) return absent(x) ? 1 : -1;
                const comparison = absent(x) ? 0 : typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' });
                return direction * comparison || b.addedOrder - a.addedOrder;
            });
            const limit = Number(filters.limit);
            return { rows: limit > 0 ? matches.slice(0, limit) : matches, matched: matches.length, total: this.records.size };
        }
    }
    // Count each identified vessel once and find the most common gear among them
    function stats(rows) {
        const vessels = new Map();
        const aliases = new Map();
        // Join records that share an IMO, MMSI or API vessel ID
        for (const row of rows) {
            if (row.source === 'Area grid') continue;
            const ids = [['imo', row.imo], ['mmsi', row.mmsi], ['id', row.vesselId]]
                .filter(([, value]) => clean(value) && !/^(0+|unknown|n\/a|—)$/i.test(clean(value)))
                .map(([kind, value]) => `${kind}:${clean(value)}`);
            if (!ids.length) continue;
            const matches = [...new Set(ids.map(id => aliases.get(id)).filter(Boolean))];
            const vessel = matches[0] || { ids: new Set(), gears: new Map() };
            // Merge any records that turn out to belong to the same vessel
            for (const other of matches.slice(1)) {
                for (const id of other.ids) vessel.ids.add(id);
                for (const [key, label] of other.gears) vessel.gears.set(key, label);
                vessels.delete(other);
            }
            for (const id of ids) vessel.ids.add(id);
            for (const id of vessel.ids) aliases.set(id, vessel);
            for (const gear of clean(row.gear).split(',').map(clean).filter(Boolean)) {
                if (validGear(gear)) vessel.gears.set(normal(gear), gear);
            }
            vessels.set(vessel, vessel);
        }
        // Count a gear only once per vessel even if it appears in several searches
        const gears = new Map();
        for (const vessel of vessels.values()) {
            for (const [key, label] of vessel.gears) {
                const previous = gears.get(key);
                gears.set(key, { label: previous?.label || label, count: (previous?.count || 0) + 1 });
            }
        }
        const top = [...gears.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))[0];
        // Add up unique fishing events without mixing in overlapping grid estimates
        const eventRows = rows.filter(row => row.event && row.source !== 'Area grid' && clean(row.hours) && Number.isFinite(Number(row.hours)));
        return { vesselCount: vessels.size, topGear: top?.label || '', hours: eventRows.length ? eventRows.reduce((sum, row) => sum + Number(row.hours), 0) : null };
    }
    // Use the same visible columns for the table and its CSV export
    function columns(row) { return [row.name,row.mmsi,row.flag,row.gear,row.type,(row.sources || [row.source]).join(' / '),row.event,row.hours,row.position?.map(n => n.toFixed(5)).join(', ')].map(show); }
    // Expose the functions used by the dashboard
    return { Store, vessels, area, columns, stats };
})();

// Handle the dashboard searches, map, activity log and downloads


// Keep each account's collected records and download count on this browser
const dashboardStorageKey = `fisheries-dashboard-v1:${document.body.dataset.dashboardUser}`;
let storageWarningShown = false;
function saveDashboard() {
    try {
        localStorage.setItem(dashboardStorageKey, JSON.stringify({ rows: [...activityLog.records.values()], savedDatasets }));
    } catch (error) {
        if (!storageWarningShown) {
            storageWarningShown = true;
            console.warn('Could not save dashboard locally:', error);
            const notice = document.getElementById('storage-notice');
            if (notice) notice.textContent = 'Browser storage is full or unavailable. Recent results may not survive refresh.';
        }
    }
}

// Keep track of how many CSV downloads have been started
let savedDatasets = 0;

// Download only the filtered rows from the activity log
function downloadCSV() {
    const table = document.getElementById("activity-log-table");
    const rows = [...table.querySelectorAll("tbody tr")];

    // Ignore the "No data loaded yet" placeholder
    const dataRows = rows.filter(row => !row.querySelector("[colspan]"));

    if (dataRows.length === 0) {
        alert("No data to download. Load the fishing data first.");
        return;
    }

    // Make sure commas and quotes do not break the CSV
    function escapeCSV(value) {
        let text = value.trim();

        // Prevent spreadsheet programs from executing text as formulas
        if (/^[=+\-@]/.test(text)) {
            text = "'" + text;
        }

        return '"' + text.replace(/"/g, '""') + '"';
    }

    // Use the same headings as the visible table
    const headers = [...table.querySelectorAll("thead th")]
        .map(cell => escapeCSV(cell.textContent))
        .join(",");

    const data = dataRows.map(row =>
        [...row.querySelectorAll("td")]
            .map(cell => escapeCSV(cell.textContent))
            .join(",")
    );

    // Build the CSV file so it opens properly in Excel
    const csv = "\uFEFF" + [headers, ...data].join("\r\n");
    const blob = new Blob([csv], {
        type: "text/csv;charset=utf-8;"
    });

    // Create a temporary download link
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download = `fishing-data-${new Date().toISOString().slice(0, 10)}.csv`;

    document.body.appendChild(link);
    link.click();
    link.remove();

    // Add one to the saved datasets counter after starting the download
    document.getElementById("kpi-pending").textContent = ++savedDatasets;
    saveDashboard();

    // Clean up the temporary link after the download
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Keep one collection of records from both vessel searches and area searches
const activityLog = new ActivityLog.Store();
// Bring back collected data before drawing the dashboard
try {
    const saved = JSON.parse(localStorage.getItem(dashboardStorageKey) || 'null');
    if (saved && Array.isArray(saved.rows)) activityLog.add(saved.rows.filter(row => row && typeof row.key === 'string'));
    if (Number.isSafeInteger(saved?.savedDatasets) && saved.savedDatasets >= 0) savedDatasets = saved.savedDatasets;
} catch (error) { console.warn('Could not restore dashboard:', error); }
 document.getElementById('kpi-pending').textContent = savedDatasets;
let activeLogFilters = {};
let selectedLogKey = null;
let manualSearchController = null;
let areaSearchController = null;
let latestAreaGear = "—";


// Update the counters using all collected vessels, not just the filtered rows
function updateDashboardStats() {
    const stats = ActivityLog.stats(activityLog.filter().rows);
    document.getElementById("kpi-vessels").textContent = stats.vesselCount;
    document.getElementById("kpi-gear").textContent = stats.topGear || "-";
    // Count collected fishing events from both searches without counting duplicates
    document.getElementById("kpi-hours").textContent = stats.hours === null ? "-" : `${stats.hours.toFixed(1)} hrs`;
    saveDashboard();
}
const logForm = document.getElementById("log-filter-form");

// Display only matching records and keep the original collection unchanged
function renderActivityLog() {
    syncDateOptions();
    const tbody = document.getElementById("vessel-tbody");
    const { rows, matched, total } = activityLog.filter(activeLogFilters);
    tbody.replaceChildren();
    for (const row of rows) {
        const tr = document.createElement("tr");
        for (const value of ActivityLog.columns(row)) {
            const td = document.createElement("td");
            td.textContent = value;
            tr.appendChild(td);
        }
        // Only rows with real coordinates can move the map
        if (row.position) {
            tr.classList.add("locatable-row");
            tr.dataset.logKey = row.key;
            tr.classList.toggle("selected-log-row", row.key === selectedLogKey);
            tr.tabIndex = 0;
            const select = () => selectLogRow(row, tr);
            tr.addEventListener("click", select);
            tr.addEventListener("keydown", event => {
                if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(); }
            });
        }
        tbody.appendChild(tr);
    }
    // Show a message when there are no rows to display
    if (!rows.length) {
        const tr = tbody.insertRow();
        const td = tr.insertCell();
        td.colSpan = 9;
        td.textContent = total ? "No records match these filters." : "No data loaded yet.";
    }
    document.getElementById("log-status").textContent = `${rows.length} shown of ${total} total`;
}

// Highlight the same vessel whether it was clicked on the map or in the log
function highlightVessel(key) {
    selectedLogKey = key;
    document.querySelectorAll(".locatable-row").forEach(tr => {
        tr.classList.toggle("selected-log-row", tr.dataset.logKey === key);
    });
    for (const [markerKey, marker] of eventMarkers) {
        const selected = markerKey === key;
        marker.setRadius(vesselDotRadius(selected));
        marker.setStyle({ color: selected ? "#34d399" : "#ffffff", weight: selected ? 1.5 : 0.4 });
    }
    eventMarkers.get(key)?.bringToFront();
}

// Scroll to the map when a vessel is selected from the log
function selectLogRow(row, tr) {
    if (!map) return;
    highlightVessel(row.key);
    const marker = eventMarkers.get(row.key);
    // Show the dots when a vessel is selected from the log
    if (marker && !map.hasLayer(eventLayer)) {
        document.getElementById('map-display').value = 'both';
        syncMapDisplay();
    }
    document.getElementById("map").scrollIntoView({ behavior: "smooth", block: "center" });
    map.stop();
    map.setView(row.position, Math.max(8, map.getZoom()));
    if (marker) { marker.bringToFront(); marker.openPopup(); }
    else L.popup().setLatLng(row.position).setContent(document.createTextNode(row.name || "Fishing activity")).openOn(map);
}

// Work out the available dates using the other selected filters
function availableDateBounds() {
    const filters = Object.fromEntries(new FormData(logForm));
    delete filters.fromDate;
    delete filters.toDate;
    delete filters.limit;
    const dates = activityLog.filter(filters).rows.map(row => row.date).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date || '')).sort();
    return { min: dates[0] || '', max: dates.at(-1) || '' };
}

// Snap dates outside the available range to the nearest valid date
function clampLogDate(input, side) {
    if (input.disabled) return;
    if (!input.value) input.value = side === 'from' ? input.min : input.max;
    if (input.value < input.min) input.value = input.min;
    if (input.value > input.max) input.value = input.max;
}

// Keep the calendar within the earliest and latest matching dates
function syncDateOptions() {
    const { min, max } = availableDateBounds();
    const format = date => date.split('-').reverse().join('/');
    document.getElementById('log-date-range').textContent = min ? `Available dates: ${format(min)} – ${format(max)}` : 'No dated records match these filters.';
    for (const side of ['from', 'to']) {
        const check = document.getElementById(`log-${side}-mode`);
        const input = document.getElementById(`log-${side}-date`);
        check.disabled = !min && !check.checked && !activeLogFilters[`${side}Date`];
        input.min = min;
        input.max = max;
        input.disabled = !check.checked || !min;
        if (input.disabled) input.value = '';
        else clampLogDate(input, side);
    }
}

// Update the date range when the user changes the other filters
logForm.addEventListener('input', event => {
    if (['query', 'flag', 'type', 'gear', 'source'].includes(event.target.name)) syncDateOptions();
});
logForm.addEventListener('change', event => {
    if (event.target.name === 'source') syncDateOptions();
    // Leave sorting and other filter changes pending until Apply filters is pressed
});
for (const side of ['from', 'to']) {
    const check = document.getElementById(`log-${side}-mode`);
    const input = document.getElementById(`log-${side}-date`);
    check.addEventListener('change', () => {
        // Turning a date filter off applies straight away without applying other pending changes
        if (!check.checked) {
            delete activeLogFilters[`${side}Date`];
            renderActivityLog();
        } else {
            // Enable the calendar but wait for Apply filters before changing the results
            syncDateOptions();
        }
    });
    input.addEventListener('change', () => clampLogDate(input, side));
    input.addEventListener('blur', () => clampLogDate(input, side));
}

// Apply filters to the whole collection, not just the latest search
logForm.addEventListener("submit", event => {
    event.preventDefault();
    syncDateOptions();
    const filters = Object.fromEntries(new FormData(logForm));
    const error = document.getElementById("log-filter-error");
    // Keep the previous results if the dates are the wrong way round
    if (filters.fromDate && filters.toDate && filters.fromDate > filters.toDate) {
        error.textContent = "From date must be on or before To date.";
        return;
    }
    error.textContent = "";
    activeLogFilters = filters;
    renderActivityLog();
});

// Reset the view without deleting collected records
logForm.addEventListener("reset", () => {
    activeLogFilters = {};
    for (const side of ['from', 'to']) {
        document.getElementById(`log-${side}-mode`).checked = false;
    }
    document.getElementById("log-filter-error").textContent = "";
    queueMicrotask(renderActivityLog);
});

// Start a fresh collection only when the user confirms
document.getElementById("clear-log").addEventListener("click", () => {
    if (confirm("Clear all collected activity log records?")) {
        manualSearchController?.abort("cancelled");
        areaSearchController?.abort("cleared");
        selectedLogKey = null;
        activityLog.clear();
        activeLogFilters = {};
        logForm.reset();
        eventLayer?.clearLayers();
        eventMarkers.clear();
        gridLayer?.clearLayers();
        officialGrid = null;
        latestAreaGear = "—";
        renderActivityLog();
        updateDashboardStats();
    }
});

// Cancel the active search without removing results already collected
const cancelManual = document.getElementById('cancel-vessel-search');
cancelManual.addEventListener('click', () => manualSearchController?.abort('cancelled'));
const cancelArea = document.getElementById('cancel-area-search');
cancelArea.addEventListener('click', () => areaSearchController?.abort('cancelled'));

// Search for vessels and collect their fishing events
document.getElementById("vessel-search-form")?.addEventListener("submit", async event => {
    event.preventDefault();
    const query = document.getElementById("vessel-query").value.trim();
    const status = document.getElementById("vessel-search-status");
    const button = event.currentTarget.querySelector("button[type=submit]");
    if (manualSearchController) return;
    if (!query) { status.hidden = false; status.textContent = "Enter a vessel name, IMO or MMSI."; return; }
    // Stop the user sending another search while this one loads
    button.disabled = true;
    cancelManual.hidden = false;
    const controller = new AbortController();
    manualSearchController = controller;
    status.hidden = true;
    const originalLabel = button.textContent;
    button.textContent = "Searching...";
    // Ask the server for matching vessel details
    try {
        const params = new URLSearchParams({ query, stream: '1' });
        // Stop waiting if the server sends nothing for too long
        let timer;
        const resetTimer = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort("timeout"), 90000); };
        resetTimer();
        let identities = [], eventCount = 0, failed = 0, done = false;
        const eventIds = new Set(), eventMmsis = new Set();
        try {
            const response = await fetch(`/api/vessels/events?${params}`, { signal: controller.signal });
            if (!response.ok) throw new Error((await response.json()).error || 'Search failed.');
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            // Add each page to the log and map without waiting for the rest
            function accept(data) {
                if (controller.signal.aborted) return;
                if (data.error) throw new Error(data.error);
                if (data.entries) identities = ActivityLog.vessels(data.entries);
                if (data.vesselEvents?.length) {
                    const events = ActivityLog.area([], data.vesselEvents, 'LOW', 'Vessel search');
                    const byId = new Map(identities.map(row => [row.vesselId, row]));
                    const byMmsi = new Map(identities.filter(row => row.mmsi).map(row => [String(row.mmsi), row]));
                    for (const row of events) {
                        const identity = byId.get(row.vesselId) || byMmsi.get(String(row.mmsi));
                        if (identity) for (const field of ['name','mmsi','imo','flag','type','gear']) if (!row[field]) row[field] = identity[field];
                        if (row.vesselId) eventIds.add(row.vesselId);
                        if (row.mmsi) eventMmsis.add(String(row.mmsi));
                    }
                    activityLog.add(events);
                    plotEvents(events, eventCount === 0);
                    eventCount += events.length;
                    button.textContent = `Searching (${eventCount})...`;
                    renderActivityLog();
                    updateDashboardStats();
                }
                if (data.done) { done = true; failed = data.failedEventLookups || 0; }
            }
            while (true) {
                const chunk = await reader.read();
                if (chunk.done) break;
                resetTimer();
                buffer += decoder.decode(chunk.value, { stream: true });
                let newline;
                while ((newline = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
                    if (line.trim()) accept(JSON.parse(line));
                }
            }
            if (buffer.trim()) accept(JSON.parse(buffer));
            if (!done) throw new Error('Search ended early. Collected results kept.');
        } finally {
            clearTimeout(timer);
            // Keep identity details when there are no matching fishing events
            if (!controller.signal.aborted) activityLog.add(identities.filter(row => !eventIds.has(row.vesselId) && (!row.mmsi || !eventMmsis.has(String(row.mmsi)))));
            renderActivityLog();
            updateDashboardStats();
        }
        status.hidden = eventCount > 0 && !failed;
        status.textContent = failed ? 'Some fishing history could not be retrieved. Collected results kept.' : eventCount ? '' : identities.length ? 'No fishing events found.' : 'No matching vessels found.';
    } catch (error) {
        status.hidden = false;
        status.textContent = controller.signal.aborted ? (controller.signal.reason === 'cancelled' ? 'Search cancelled. Collected results kept.' : 'Search timed out. Collected results kept.') : error.message;
    } finally { controller.abort(); manualSearchController = null; cancelManual.hidden = true; button.disabled = false; button.textContent = originalLabel; }
});

// Keep track of the map and its layers
let map;
let gridLayer;
let areaBoxLayer;
let eventLayer;
const eventMarkers = new Map();
let officialGrid = null;

// Show either map layer or both without changing the collected records
function syncMapDisplay() {
    if (!map) return;
    const mode = document.getElementById('map-display').value;
    for (const [layer, visible] of [[eventLayer, mode !== 'grid'], [gridLayer, mode !== 'dots']]) {
        if (visible && !map.hasLayer(layer)) map.addLayer(layer);
        if (!visible && map.hasLayer(layer)) map.removeLayer(layer);
    }
    if (mode !== 'dots') redrawGrid();
}

// Group collected area event positions into cells when an official grid is unavailable
function redrawGrid() {
    if (!gridLayer) return;
    gridLayer.clearLayers();
    const resolution = document.getElementById('spatial-res').value;
    const size = resolution === 'HIGH' ? 0.01 : 0.1;
    const official = officialGrid && officialGrid.resolution === resolution;
    if (official) {
        drawOfficialCells(officialGrid.records, resolution);
        return;
    }
    const cells = new Map();
    for (const row of activityLog.records.values()) {
        if (!(row.sources || [row.source]).includes('Area event') || !row.position) continue;
        const [lat, lon] = row.position;
        const y = Math.min(Math.floor(lat / size), Math.round(90 / size) - 1);
        const x = Math.min(Math.floor(lon / size), Math.round(180 / size) - 1);
        const key = `${y},${x}`;
        const cell = cells.get(key) || { lat: y * size, lon: x * size, count: 0 };
        cell.count++;
        cells.set(key, cell);
    }
    for (const cell of cells.values()) {
        const color = cell.count > 20 ? '#ef4444' : cell.count > 5 ? '#facc15' : '#34d399';
        L.rectangle([[cell.lat, cell.lon], [cell.lat + size, cell.lon + size]], {pane: "fishingGridPane", color, weight: 1, fillOpacity: 0.45})
            .bindPopup(`Collected fishing event positions: ${cell.count}`).addTo(gridLayer);
    }
}

document.getElementById('map-display').addEventListener('change', syncMapDisplay);
document.getElementById('spatial-res').addEventListener('change', redrawGrid);

// Keep dots small when zoomed out and make them easier to see when zoomed in
function vesselDotRadius(selected = false) {
    const zoom = map ? map.getZoom() : 5;
    const radius = Math.min(6, Math.max(1.5, 1.5 + (zoom - 6) * 0.5));
    return selected ? radius + 2 : radius;
}

// Resize the visible dots without changing their invisible click areas
function resizeVesselDots() {
    for (const [key, marker] of eventMarkers) {
        marker.setRadius(vesselDotRadius(key === selectedLogKey));
    }
}

// Plot collected fishing events and keep their popups safe to display
function plotEvents(rows, zoom = false) {
    if (!eventLayer || !map) return;
    const points = [];
    for (const row of rows) {
        if (!row.position) continue;
        points.push(row.position);
        if (eventMarkers.has(row.key)) continue;
        const popup = document.createElement("div");
        for (const line of [row.name || "Unnamed vessel", `MMSI: ${row.mmsi || "—"}`, `Event: ${row.event || "—"}`, `Hours: ${row.hours || "—"}`, `Position: ${row.position.join(", ")}`]) {
            const item = document.createElement("div"); item.textContent = line; popup.appendChild(item);
        }
        // Keep the visible dots small so the grid colours stand out
        const marker = L.circleMarker(row.position, { pane: "vesselEventPane", radius: vesselDotRadius(row.key === selectedLogKey), color: "#ffffff", weight: 0.4, fillColor: "#06b6d4", fillOpacity: 0.8, interactive: false }).bindPopup(popup).addTo(eventLayer);
        // Give each dot a bigger invisible click area above the grid
        L.circleMarker(row.position, { pane: "vesselHitPane", radius: 7, stroke: false, fill: true, fillColor: "#000000", fillOpacity: 0, bubblingMouseEvents: false })
            .on("click", () => {
                highlightVessel(row.key);
                marker.openPopup();
            }).addTo(eventLayer);
        eventMarkers.set(row.key, marker);
    }
    if (zoom && points.length) map.fitBounds(L.latLngBounds(points), { padding: [25, 25], maxZoom: 8 });
}

// Set up the map when the page is ready
document.addEventListener("DOMContentLoaded", () => {
    const mapElement = document.getElementById("map");
    if (!mapElement || typeof L === "undefined") return;

    map = L.map("map").setView([57.8, -1.0], 5);
    map.on("zoomend", resizeVesselDots);

    // Load the base map tiles
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "&copy; OpenStreetMap contributors | Global Fishing Watch 4Wings"
    }).addTo(map);

    // Draw grids above the dots but keep invisible vessel click areas on top
    map.createPane("vesselEventPane").style.zIndex = 410;
    map.createPane("fishingGridPane").style.zIndex = 420;
    map.createPane("areaOutlinePane").style.zIndex = 430;
    map.createPane("vesselHitPane").style.zIndex = 440;
    map.getPane("areaOutlinePane").style.pointerEvents = "none";
    map.getPane("vesselEventPane").style.pointerEvents = "none";

    gridLayer = L.layerGroup().addTo(map);
    areaBoxLayer = L.layerGroup().addTo(map);
    eventLayer = L.layerGroup().addTo(map);
    previewArea();
    plotEvents([...activityLog.records.values()].filter(row => row.source !== "Area grid"));
    syncMapDisplay();
});

// Show the selected area without loading any fishing data
function previewArea() {
    if (!map || !areaBoxLayer) return;
    const values = ['min-lat', 'min-lng', 'max-lat', 'max-lng'].map(id => document.getElementById(id).value.trim());
    const [south, west, north, east] = values.map(Number);
    if (values.some(value => !value) || !values.map(Number).every(Number.isFinite) || south < -90 || north > 90 || west < -180 || east > 180 || south >= north || west >= east) return;
    const bounds = [[south, west], [north, east]];
    areaBoxLayer.clearLayers();
    L.rectangle(bounds, {
        pane: "areaOutlinePane",
        color: "#06b6d4",
        weight: 2,
        dashArray: "6, 6",
        fillOpacity: 0.05,
        interactive: false
    }).addTo(areaBoxLayer);
    map.fitBounds(bounds, { padding: [20, 20] });
}

// Update the coordinates and preview the area when a preset is chosen
document.getElementById("area-preset")?.addEventListener("change", event => {
    const value = event.target.value;
    if (value === "VIEWPORT" && map) {
        const bounds = map.getBounds();
        document.getElementById("min-lat").value = bounds.getSouth().toFixed(2);
        document.getElementById("min-lng").value = bounds.getWest().toFixed(2);
        document.getElementById("max-lat").value = bounds.getNorth().toFixed(2);
        document.getElementById("max-lng").value = bounds.getEast().toFixed(2);
    } else if (value.includes(",")) {
        const [minLat, minLng, maxLat, maxLng] = value.split(",");
        document.getElementById("min-lat").value = minLat;
        document.getElementById("min-lng").value = minLng;
        document.getElementById("max-lat").value = maxLat;
        document.getElementById("max-lng").value = maxLng;
    }
    previewArea();
    if (!areaSearchController) document.getElementById("area-status").textContent = "";
});

// Leave dates open by default without disabling grid resolution
const allAreaDates = document.getElementById('area-all-dates');
function syncAreaDates() {
    const all = allAreaDates.checked;
    document.getElementById('area-custom-dates').hidden = all;
    for (const id of ['start-date','end-date']) document.getElementById(id).disabled = all;
}
allAreaDates.addEventListener('change', syncAreaDates);
syncAreaDates();

// Submit the area and stream each page into the log and map
document.getElementById("area-filter-form")?.addEventListener("submit", async event => {
    event.preventDefault();

    if (areaSearchController) return;
    const controller = new AbortController();
    areaSearchController = controller;
    const button = event.currentTarget.querySelector('button[type=submit]');
    button.disabled = true;
    const originalLabel = button.textContent;
    button.textContent = "Searching...";
    cancelArea.hidden = false;
    const status = document.getElementById("area-status");
    const minLat = parseFloat(document.getElementById("min-lat").value);
    const minLng = parseFloat(document.getElementById("min-lng").value);
    const maxLat = parseFloat(document.getElementById("max-lat").value);
    const maxLng = parseFloat(document.getElementById("max-lng").value);
    const startDate = document.getElementById("start-date").value;
    const endDate = document.getElementById("end-date").value;
    const resolution = document.getElementById("spatial-res").value;

    status.textContent = "";
    const allDates = allAreaDates.checked;
    latestAreaGear = "—";
    let count = 0, done = false, warning = "";
    let gridRecords = [];
    let timer;
    const resetTimer = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort("timeout"), 90000); };
    resetTimer();
    officialGrid = null;
    redrawGrid();

    // Keep the outline in sync with the coordinates being searched
    previewArea();

    // Send the selected area and dates to the server
    try {
        const response = await fetch("/api/4wings/area?stream=1", {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ minLat, minLng, maxLat, maxLng, startDate, endDate, resolution, allDates })
        });
        if (!response.ok) throw new Error((await response.json()).error || 'Area search failed.');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        // Add events as they arrive and update the same rows when gear details arrive
        function accept(data) {
            if (controller.signal.aborted) return;
            if (data.error) throw new Error(data.error);
            if (data.warning) warning = data.warning;
            if (data.entries) {
                gridRecords = data.entries.flatMap(entry => Object.values(entry).flat());
                if (gridRecords.length) { officialGrid = {records: gridRecords, resolution}; redrawGrid(); }
            }
            if (data.vesselEvents?.length) {
                render4WingsData([], data.vesselEvents, resolution, data.vesselIdentities || [], false);
                count = data.collected || count;
                button.textContent = `Searching (${count})...`;

            }
            if (data.done) done = true;
        }
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            resetTimer();
            buffer += decoder.decode(chunk.value, {stream: true});
            let newline;
            while ((newline = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0,newline); buffer = buffer.slice(newline+1);
                if (line.trim()) accept(JSON.parse(line));
            }
        }
        if (buffer.trim()) accept(JSON.parse(buffer));
        if (!done) throw new Error('Area search ended early. Collected results kept.');
        status.textContent = warning;
    } catch (error) {
        status.textContent = controller.signal.aborted ? "Area search stopped. Collected results kept." : error.message;
    } finally {
        clearTimeout(timer);
        if (!controller.signal.aborted) controller.abort();
        // Keep the custom grid even if the event search was cancelled
        if (gridRecords.length && controller.signal.reason !== "cleared") render4WingsData(gridRecords, [], resolution, [], true, count === 0 && done);
        areaSearchController = null;
        cancelArea.hidden = true;
        button.disabled = false;
        button.textContent = originalLabel;
    }
});

// Draw the latest area results and add them to the log
function render4WingsData(records, vesselEvents, resolution, identities = [], drawGrid = true, gridFallback = true) {
    if (drawGrid && records.length) officialGrid = {records, resolution};
    const eventRows = ActivityLog.area([], vesselEvents, resolution);
    // Fill missing gear using the matching vessel identity rather than the surrounding grid
    const identityRows = ActivityLog.vessels(identities);
    for (const row of eventRows) {
        const identity = identityRows.find(v => v.vesselId === row.vesselId || (v.mmsi && row.mmsi && String(v.mmsi) === String(row.mmsi)));
        if (identity) for (const field of ['name', 'mmsi', 'imo', 'flag', 'type', 'gear']) if (!row[field] || /^(insufficient[ _-]+data|unknown|n\/a|[-—])$/i.test(row[field])) row[field] = identity[field];
    }
    plotEvents(eventRows);
    const added = activityLog.add(eventRows.length ? eventRows : gridFallback ? ActivityLog.area(records, [], resolution) : []);
    renderActivityLog();
    updateDashboardStats();
    if (document.getElementById('map-display').value !== 'dots') redrawGrid();
    return added;
}

// Draw the official grid cells when the API returns a custom-date report
function drawOfficialCells(records, resolution) {
    const cellSize = resolution === "HIGH" ? 0.01 : 0.1;
    let totalHours = 0;
    const gearCounts = {};
    const flagGearMap = {};

    // Work through each grid cell and count its fishing hours
    records.forEach(cell => {
        const lat = Number(cell.lat);
        const lon = Number(cell.lon);
        const hours = Number(cell.hours) || 0;
        const gear = cell.geartype || "Unknown";
        const flag = cell.flag || "UNK";

        totalHours += hours;
        gearCounts[gear] = (gearCounts[gear] || 0) + hours;
        if (!flagGearMap[flag] || gearCounts[gear] > (gearCounts[flagGearMap[flag]] || 0)) {
            flagGearMap[flag] = gear;
        }

        // Colour each grid cell based on its fishing hours
        if (gridLayer && !isNaN(lat) && !isNaN(lon)) {
            const color = hours > 20 ? "#ef4444" : hours > 5 ? "#facc15" : "#34d399";
            L.rectangle([[lat, lon], [lat + cellSize, lon + cellSize]], {
                pane: "fishingGridPane",
                color,
                weight: 1,
                fillColor: color,
                fillOpacity: 0.65
            })
            .bindPopup(
                `<b>Grid Cell:</b> ${lat.toFixed(2)}, ${lon.toFixed(2)}<br>` +
                `<b>Fishing Hours:</b> ${hours.toFixed(2)}h<br>` +
                `<b>Vessels in Cell:</b> ${cell.vesselIDs || 1}<br>` +
                `<b>Gear:</b> ${gear} (${flag})<br>` +
                `<b>Date:</b> ${cell.date || "N/A"}`
            )
            .addTo(gridLayer);
        }
    });

}

// Restore the table and counters even if the map library is unavailable
renderActivityLog();
updateDashboardStats();
