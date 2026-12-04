// Put the different API results into the same log format
const ActivityLog = (() => {
    // Make the API values easier to work with
    const list = value => value == null ? [] : Array.isArray(value) ? value : [value];
    const clean = value => String(value ?? '').trim();
    const normal = value => clean(value).toLowerCase().replace(/[_-]+/g, ' ');
    const show = value => clean(value) || '—';
    // Read the vessel and gear labels that the API actually provides
    function labels(sources, keys) {
        return [...new Set(sources.flatMap(source => keys.flatMap(key => list(source?.[key]).map(v => typeof v === 'object' ? v?.name || v?.value || v?.shiptype || v?.geartype : v))).map(clean).filter(Boolean))].join(', ');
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
                const registry = list(entry.registryInfo).find(info => info.ssvid === identity.ssvid) || {};
                const combined = list(entry.combinedSourcesInfo).filter(info => !info.vesselId || info.vesselId === vesselId);
                const sources = [identity, registry, ...combined];
                const row = { source: 'Vessel search', vesselId, name: identity.shipname || registry.shipname, mmsi: identity.ssvid || registry.ssvid, imo: identity.imo && identity.imo !== '0' ? identity.imo : registry.imo, flag: identity.flag || registry.flag, type: labels(sources, ['shiptype','shiptypes','shiptypesByYear','vesselType','vesselTypes']), gear: labels(sources, ['geartype','geartypes','geartypesByYear','gearType']) };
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
            const row = { source, vesselId: v.id, name: v.name, mmsi: v.ssvid, imo: v.imo, flag: v.flag, type: v.type, gear: labels([v, ev], ['geartype', 'gearType', 'geartypes', 'gearTypes']), date: ev.start?.slice(0,10), event: `${ev.type || 'fishing'} (${ev.start?.slice(0,10) || 'unknown date'})`, hours: Number.isFinite(hours) && hours >= 0 ? hours.toFixed(2) : '', position: position(ev.position?.lat, ev.position?.lon ?? ev.position?.lng) };
            row.key = JSON.stringify(['Fishing event', ev.id || [v.id || v.ssvid || v.name, ev.type, ev.start, ev.end, row.position]]);
            row.sources = [source];
            return row;
        });
        // Use grid cells when there are no individual vessel events
        return records.map(cell => ({ source: 'Area grid', name: `Grid Cell (${cell.vesselIDs ?? 'unknown'} vessels)`, flag: cell.flag, gear: cell.geartype, date: cell.date?.slice(0,10), event: `Fishing (${cell.date || 'unknown date'})`, hours: clean(cell.hours) && Number.isFinite(Number(cell.hours)) ? Number(cell.hours).toFixed(2) : '', position: position(cell.lat, cell.lon), key: JSON.stringify(['Area grid', resolution, cell.lat, cell.lon, cell.date, cell.flag, cell.geartype, cell.hours, cell.vesselIDs]) }));
    }
    // Keep records in a map so repeat searches do not create duplicates
    class Store {
        // Start with an empty collection
        constructor() { this.records = new Map(); }
        // Add new rows or update rows that already exist
        add(rows) { let added = 0; for (const row of rows) { const previous = this.records.get(row.key); if (!previous) added++; const sources = [...new Set([...(previous?.sources || (previous ? [previous.source] : [])), ...(row.sources || [row.source])])]; this.records.set(row.key, { ...previous, ...row, sources }); } return added; }
        // Remove every collected record
        clear() { this.records.clear(); }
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
                if (!/^(unknown|unk|n\/a|—)$/i.test(gear)) vessel.gears.set(normal(gear), gear);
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


// Keep track of how many CSV downloads have been started on this page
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

    // Clean up the temporary link after the download
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Keep one collection of records from both vessel searches and area searches
const activityLog = new ActivityLog.Store();
let activeLogFilters = {};
let latestAreaGear = "—";


// Update the counters using all collected vessels, not just the filtered rows
function updateDashboardStats() {
    const stats = ActivityLog.stats(activityLog.filter().rows);
    document.getElementById("kpi-vessels").textContent = stats.vesselCount;
    document.getElementById("kpi-gear").textContent = stats.topGear || latestAreaGear;
    // Count collected fishing events from both searches without counting duplicates
    document.getElementById("kpi-hours").textContent = stats.hours === null ? "—" : `${stats.hours.toFixed(1)} hrs`;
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
        if (row.position) tr.addEventListener("click", () => { if (map) { map.flyTo(row.position, 8); eventMarkers.get(row.key)?.openPopup(); } });
        tbody.appendChild(tr);
    }
    // Show a message when there are no rows to display
    if (!rows.length) {
        const tr = tbody.insertRow();
        const td = tr.insertCell();
        td.colSpan = 9;
        td.textContent = total ? "No records match these filters." : "No data loaded yet.";
    }
    document.getElementById("log-status").textContent = `${rows.length} shown of ${matched} matching / ${total} collected.`;
}

// Offer only dates that actually exist in the collected log
function syncDateOptions() {
    const dates = [...new Set(activityLog.filter().rows.map(row => row.date).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date || '')))].sort();
    for (const side of ['from', 'to']) {
        const check = document.getElementById(`log-${side}-mode`);
        const select = document.getElementById(`log-${side}-date`);
        const previous = select.value;
        check.disabled = !dates.length;
        if (!dates.length) check.checked = false;
        select.replaceChildren(new Option('All', ''));
        for (const date of dates) select.add(new Option(date.split('-').reverse().join('/'), date));
        select.disabled = !check.checked;
        if (check.checked) select.value = dates.includes(previous) ? previous : dates[side === 'from' ? 0 : dates.length - 1];
    }
}
// Turn each date filter on or off with its checkbox
for (const side of ['from', 'to']) {
    const check = document.getElementById(`log-${side}-mode`);
    check.addEventListener('change', () => {
        if (!check.checked) delete activeLogFilters[`${side}Date`];
        renderActivityLog();
    });
}

// Apply filters to the whole collection, not just the latest search
logForm.addEventListener("submit", event => {
    event.preventDefault();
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
    renderActivityLog();
});

// Start a fresh collection only when the user confirms
document.getElementById("clear-log").addEventListener("click", () => {
    if (confirm("Clear all collected activity log records?")) {
        activityLog.clear();
        activeLogFilters = {};
        logForm.reset();
        eventLayer?.clearLayers();
        eventMarkers.clear();
        latestAreaGear = "—";
        renderActivityLog();
        updateDashboardStats();
    }
});

// Search for vessels and collect their fishing events
document.getElementById("vessel-search-form")?.addEventListener("submit", async event => {
    event.preventDefault();
    const query = document.getElementById("vessel-query").value.trim();
    const status = document.getElementById("vessel-search-status");
    const button = event.currentTarget.querySelector("button[type=submit]");
    if (!query) { status.hidden = false; status.textContent = "Enter a vessel name, IMO or MMSI."; return; }
    // Stop the user sending another search while this one loads
    button.disabled = true;
    status.hidden = true;
    const originalLabel = button.textContent;
    button.textContent = "Searching...";
    // Ask the server for matching vessel details
    try {
        const params = new URLSearchParams({ query });
        const response = await fetch(`/api/vessels/events?${params}`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Search failed.");
        // Keep identity details for vessels that have no returned events
        const events = ActivityLog.area([], data.vesselEvents || [], "LOW", "Vessel search");
        const identities = ActivityLog.vessels(data.entries || []);
        const byId = new Map(identities.map(row => [row.vesselId, row]));
        const byMmsi = new Map(identities.filter(row => row.mmsi).map(row => [String(row.mmsi), row]));
        for (const row of events) {
            const identity = byId.get(row.vesselId) || (row.mmsi && byMmsi.get(String(row.mmsi)));
            if (identity) for (const field of ["name", "mmsi", "imo", "flag", "type", "gear"]) if (!row[field]) row[field] = identity[field];
        }
        const eventIds = new Set(events.map(row => row.vesselId));
        const eventMmsis = new Set(events.filter(row => row.mmsi).map(row => String(row.mmsi)));
        const records = [...events, ...identities.filter(row => !eventIds.has(row.vesselId) && (!row.mmsi || !eventMmsis.has(String(row.mmsi))))];
        const added = activityLog.add(records);
        plotEvents(events, true);
        renderActivityLog();
        updateDashboardStats();
        // Keep successful searches quiet and only show short notices when needed
        status.hidden = events.length > 0;
        status.textContent = events.length ? '' : identities.length ? 'No fishing events found for these vessels.' : 'No matching vessels found.';
    } catch (error) {
        status.hidden = false;
        status.textContent = error.message;
    } finally { button.disabled = false; button.textContent = originalLabel; }
});

// Keep track of the map and its layers
let map;
let gridLayer;
let areaBoxLayer;
let eventLayer;
const eventMarkers = new Map();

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
        const marker = L.circleMarker(row.position, { radius: 5, color: "#ffffff", weight: 1.5, fillColor: "#06b6d4", fillOpacity: 0.95 }).bindPopup(popup).addTo(eventLayer);
        eventMarkers.set(row.key, marker);
    }
    if (zoom && points.length) map.fitBounds(L.latLngBounds(points), { padding: [25, 25], maxZoom: 8 });
}

// Set up the map when the page is ready
document.addEventListener("DOMContentLoaded", () => {
    const mapElement = document.getElementById("map");
    if (!mapElement || typeof L === "undefined") return;

    map = L.map("map").setView([57.8, -1.0], 5);

    // Load the base map tiles
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "&copy; OpenStreetMap contributors | Global Fishing Watch 4Wings"
    }).addTo(map);

    gridLayer = L.layerGroup().addTo(map);
    areaBoxLayer = L.layerGroup().addTo(map);
    eventLayer = L.layerGroup().addTo(map);
});

// Update coordinate inputs when a preset area is chosen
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
});

// Submit area filter form and plot 4Wings grid cells on Leaflet
document.getElementById("area-filter-form")?.addEventListener("submit", async event => {
    event.preventDefault();

    const status = document.getElementById("area-status");
    const minLat = parseFloat(document.getElementById("min-lat").value);
    const minLng = parseFloat(document.getElementById("min-lng").value);
    const maxLat = parseFloat(document.getElementById("max-lat").value);
    const maxLng = parseFloat(document.getElementById("max-lng").value);
    const startDate = document.getElementById("start-date").value;
    const endDate = document.getElementById("end-date").value;
    const resolution = document.getElementById("spatial-res").value;

    status.textContent = "Loading 4Wings data for selected area...";

    // Draw the selected area bounding box on the map
    if (areaBoxLayer && map) {
        areaBoxLayer.clearLayers();
        const bounds = [[minLat, minLng], [maxLat, maxLng]];
        L.rectangle(bounds, {
            color: "#06b6d4",
            weight: 2,
            dashArray: "6, 6",
            fillOpacity: 0.05
        }).addTo(areaBoxLayer);
        map.fitBounds(bounds, { padding: [20, 20] });
    }

    // Send the selected area and dates to the server
    try {
        const response = await fetch("/api/4wings/area", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ minLat, minLng, maxLat, maxLng, startDate, endDate, resolution })
        });
        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Failed to load 4Wings area data.");
        }

        // Turn the nested 4Wings results into one list
        const records = (data.entries || []).flatMap(entry =>
            Object.values(entry).flat()
        );
        const vesselEvents = data.vesselEvents || [];

        const added = render4WingsData(records, vesselEvents, resolution, data.vesselIdentities || []);
        status.textContent = `Loaded ${records.length} grid cells and ${vesselEvents.length} vessel events in area; ${added} new log records added.`;
    } catch (error) {
        status.textContent = error.message;
    }
});

// Draw the latest area results and add them to the log
function render4WingsData(records, vesselEvents, resolution, identities = []) {
    if (gridLayer) gridLayer.clearLayers();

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

    // Keep event markers from both search types on the map
    const eventRows = ActivityLog.area([], vesselEvents, resolution);
    // Fill missing gear using the matching vessel identity rather than the surrounding grid
    const identityRows = ActivityLog.vessels(identities);
    for (const row of eventRows) {
        const identity = identityRows.find(v => v.vesselId === row.vesselId || (v.mmsi && row.mmsi && String(v.mmsi) === String(row.mmsi)));
        if (identity) for (const field of ['name', 'mmsi', 'imo', 'flag', 'type', 'gear']) if (!row[field]) row[field] = identity[field];
    }
    plotEvents(eventRows);

    const topGear = Object.entries(gearCounts).sort((a, b) => b[1] - a[1])[0];
    latestAreaGear = topGear ? topGear[0] : "—";

    // Add area events to the shared log, using grid cells only when no events are available
    const added = activityLog.add(eventRows.length ? eventRows : ActivityLog.area(records, [], resolution));
    renderActivityLog();
    updateDashboardStats();
    return added;
}
