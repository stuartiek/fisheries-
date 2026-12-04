// Time-period fishing data comparison
let lastComparisonPayload = null;
let currentBreakdownMode = 'gear';

function syncCompareAreaBadge() {
    const badge = document.getElementById('compare-area-badge');
    if (!badge) return;
    const minLat = document.getElementById('min-lat')?.value || '56.0';
    const minLng = document.getElementById('min-lng')?.value || '-3.0';
    const maxLat = document.getElementById('max-lat')?.value || '60.0';
    const maxLng = document.getElementById('max-lng')?.value || '2.0';
    badge.textContent = `Using selected map area (${minLat}, ${minLng} to ${maxLat}, ${maxLng})`;
}

document.addEventListener('DOMContentLoaded', syncCompareAreaBadge);
document.getElementById('area-preset')?.addEventListener('change', () => setTimeout(syncCompareAreaBadge, 0));
['min-lat', 'min-lng', 'max-lat', 'max-lng'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', syncCompareAreaBadge);
});

function shiftIsoDays(isoStr, daysDelta) {
    const [year, month, day] = isoStr.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    date.setUTCDate(date.getUTCDate() + daysDelta);
    return date.toISOString().slice(0, 10);
}

function shiftIsoYears(isoStr, yearsDelta) {
    const [year, month, day] = isoStr.split('-').map(Number);
    const date = new Date(Date.UTC(year + yearsDelta, month - 1, day));
    if (date.getUTCMonth() !== month - 1) {
        return new Date(Date.UTC(year + yearsDelta, month - 1, 28)).toISOString().slice(0, 10);
    }
    return date.toISOString().slice(0, 10);
}

function applyComparisonPreset(timeframe) {
    if (timeframe === 'custom') return;
    const anchorEnd = document.getElementById('end-date')?.value || '2025-09-15';
    let periodAStart;
    let periodAEnd;
    let periodBStart;
    let periodBEnd;

    if (timeframe === 'weekly') {
        periodBEnd = anchorEnd;
        periodBStart = shiftIsoDays(periodBEnd, -6);
        periodAEnd = shiftIsoDays(periodBStart, -1);
        periodAStart = shiftIsoDays(periodAEnd, -6);
    } else if (timeframe === 'monthly') {
        periodBEnd = anchorEnd;
        periodBStart = shiftIsoDays(periodBEnd, -29);
        periodAEnd = shiftIsoDays(periodBStart, -1);
        periodAStart = shiftIsoDays(periodAEnd, -29);
    } else if (timeframe === 'yearly') {
        periodBEnd = anchorEnd;
        periodBStart = shiftIsoDays(periodBEnd, -29);
        periodAStart = shiftIsoYears(periodBStart, -1);
        periodAEnd = shiftIsoYears(periodBEnd, -1);
    } else {
        return;
    }

    document.getElementById('compare-a-start').value = periodAStart;
    document.getElementById('compare-a-end').value = periodAEnd;
    document.getElementById('compare-b-start').value = periodBStart;
    document.getElementById('compare-b-end').value = periodBEnd;
}

document.getElementById('compare-timeframe')?.addEventListener('change', event => {
    applyComparisonPreset(event.target.value);
});

['compare-a-start', 'compare-a-end', 'compare-b-start', 'compare-b-end'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', () => {
        const select = document.getElementById('compare-timeframe');
        if (select) select.value = 'custom';
    });
});

function formatDeltaText(delta, unit = '') {
    const sign = delta.diff > 0 ? '+' : '';
    const diffText = `${sign}${delta.diff}${unit}`;
    if (delta.percentChange === null) return `${diffText} (new activity)`;
    const percentSign = delta.percentChange > 0 ? '+' : '';
    return `${diffText} (${percentSign}${delta.percentChange}%)`;
}

function setBadge(elementId, text, direction) {
    const element = document.getElementById(elementId);
    if (!element) return;
    element.textContent = text;
    element.className = `delta-badge ${direction || 'flat'}`;
}

function renderComparisonChart(gearBreakdown) {
    const chart = document.getElementById('compare-chart');
    if (!chart) return;
    chart.replaceChildren();

    const topItems = (gearBreakdown || []).slice(0, 6);
    if (topItems.length === 0) {
        const message = document.createElement('p');
        message.className = 'sync-meta';
        message.textContent = 'No gear activity recorded in either period.';
        chart.appendChild(message);
        return;
    }

    const maxHours = Math.max(1, ...topItems.flatMap(item => [item.hoursA, item.hoursB]));
    topItems.forEach(item => {
        const row = document.createElement('div');
        row.className = 'chart-row';

        const label = document.createElement('div');
        label.className = 'chart-label';
        label.textContent = item.label;

        const bars = document.createElement('div');
        bars.className = 'chart-bars';

        [['a', item.hoursA], ['b', item.hoursB]].forEach(([period, hours]) => {
            const track = document.createElement('div');
            track.className = 'bar-track';
            const bar = document.createElement('div');
            bar.className = `bar-fill bar-${period}`;
            bar.style.width = `${hours === 0 ? 0 : Math.max(2, (hours / maxHours) * 100)}%`;
            const value = document.createElement('span');
            value.className = 'bar-val';
            value.textContent = `${hours.toFixed(1)}h`;
            track.append(bar, value);
            bars.appendChild(track);
        });

        row.append(label, bars);
        chart.appendChild(row);
    });
}

function renderBreakdownTable() {
    if (!lastComparisonPayload) return;
    const tbody = document.getElementById('compare-tbody');
    const columnHeader = document.getElementById('compare-breakdown-col');
    if (!tbody || !columnHeader) return;

    const isGear = currentBreakdownMode === 'gear';
    columnHeader.textContent = isGear ? 'Gear Type' : 'Flag State';
    const rows = isGear
        ? lastComparisonPayload.comparison.gearBreakdown
        : lastComparisonPayload.comparison.flagBreakdown;

    tbody.replaceChildren();
    if (!rows || rows.length === 0) {
        const row = document.createElement('tr');
        const cell = document.createElement('td');
        cell.colSpan = 4;
        cell.textContent = 'No activity recorded for this breakdown.';
        row.appendChild(cell);
        tbody.appendChild(row);
        return;
    }

    rows.slice(0, 12).forEach(item => {
        const row = document.createElement('tr');
        const label = document.createElement('td');
        label.textContent = item.label;
        const hoursA = document.createElement('td');
        hoursA.textContent = item.hoursA.toFixed(2);
        const hoursB = document.createElement('td');
        hoursB.textContent = item.hoursB.toFixed(2);
        const deltaCell = document.createElement('td');
        const badge = document.createElement('span');
        badge.className = `delta-badge ${item.direction}`;
        badge.textContent = formatDeltaText(item, 'h');
        deltaCell.appendChild(badge);
        row.append(label, hoursA, hoursB, deltaCell);
        tbody.appendChild(row);
    });
}

document.getElementById('breakdown-gear-tab')?.addEventListener('click', () => {
    currentBreakdownMode = 'gear';
    document.getElementById('breakdown-gear-tab')?.classList.add('active');
    document.getElementById('breakdown-flag-tab')?.classList.remove('active');
    renderBreakdownTable();
});

document.getElementById('breakdown-flag-tab')?.addEventListener('click', () => {
    currentBreakdownMode = 'flag';
    document.getElementById('breakdown-flag-tab')?.classList.add('active');
    document.getElementById('breakdown-gear-tab')?.classList.remove('active');
    renderBreakdownTable();
});

document.getElementById('plot-period-a-btn')?.addEventListener('click', () => {
    if (!lastComparisonPayload) return;
    const { periodA, resolution } = lastComparisonPayload;
    render4WingsData(periodA.records, periodA.vesselEvents, resolution);
    document.getElementById('area-status').textContent =
        `Showing Period A (${periodA.startDate} to ${periodA.endDate}): ${periodA.records.length} grid cells.`;
});

document.getElementById('plot-period-b-btn')?.addEventListener('click', () => {
    if (!lastComparisonPayload) return;
    const { periodB, resolution } = lastComparisonPayload;
    render4WingsData(periodB.records, periodB.vesselEvents, resolution);
    document.getElementById('area-status').textContent =
        `Showing Period B (${periodB.startDate} to ${periodB.endDate}): ${periodB.records.length} grid cells.`;
});

document.getElementById('export-compare-csv-btn')?.addEventListener('click', () => {
    if (!lastComparisonPayload) return;
    const { periodA, periodB, comparison } = lastComparisonPayload;
    const escapeCsv = value => {
        let text = String(value);
        if (/^[=+\-@]/.test(text.trim())) text = `'${text}`;
        return `"${text.replace(/"/g, '""')}"`;
    };
    const row = values => values.map(escapeCsv).join(',');
    const lines = [
        row(['Category', 'Metric', `Period A (${periodA.startDate} to ${periodA.endDate})`, `Period B (${periodB.startDate} to ${periodB.endDate})`, 'Difference', '% Change']),
        row(['Summary', 'Total Fishing Hours', periodA.summary.totalHours, periodB.summary.totalHours, comparison.totalHours.diff, comparison.totalHours.percentChange ?? 'N/A']),
        row(['Summary', 'Unique Tracked Vessels', periodA.summary.uniqueVessels, periodB.summary.uniqueVessels, comparison.uniqueVessels.diff, comparison.uniqueVessels.percentChange ?? 'N/A']),
        row(['Summary', 'Active Grid Cells', periodA.summary.activeCells, periodB.summary.activeCells, comparison.activeCells.diff, comparison.activeCells.percentChange ?? 'N/A']),
        ...comparison.gearBreakdown.map(item =>
            row(['Gear Type', item.label, item.hoursA, item.hoursB, item.diff, item.percentChange ?? 'N/A'])
        ),
        ...comparison.flagBreakdown.map(item =>
            row(['Flag State', item.label, item.hoursA, item.hoursB, item.diff, item.percentChange ?? 'N/A'])
        )
    ];

    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `fishing-comparison-${periodA.startDate}-vs-${periodB.startDate}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
});

document.getElementById('compare-form')?.addEventListener('submit', async event => {
    event.preventDefault();

    const status = document.getElementById('compare-status');
    const results = document.getElementById('compare-results');
    const submitButton = event.currentTarget.querySelector('[type="submit"]');
    const minLat = Number(document.getElementById('min-lat').value);
    const minLng = Number(document.getElementById('min-lng').value);
    const maxLat = Number(document.getElementById('max-lat').value);
    const maxLng = Number(document.getElementById('max-lng').value);
    const periodAStart = document.getElementById('compare-a-start').value;
    const periodAEnd = document.getElementById('compare-a-end').value;
    const periodBStart = document.getElementById('compare-b-start').value;
    const periodBEnd = document.getElementById('compare-b-end').value;
    const resolution = document.getElementById('compare-res').value;
    const timeframe = document.getElementById('compare-timeframe').value;

    if (periodAStart > periodAEnd || periodBStart > periodBEnd) {
        status.textContent = 'Error: End date must be on or after start date for both periods.';
        return;
    }

    lastComparisonPayload = null;
    results.classList.add('hidden');
    ['plot-period-a-btn', 'plot-period-b-btn', 'export-compare-csv-btn'].forEach(id => {
        document.getElementById(id).disabled = true;
    });
    submitButton.disabled = true;
    status.textContent = `Comparing ${periodAStart}–${periodAEnd} against ${periodBStart}–${periodBEnd}...`;

    try {
        const response = await fetch('/api/4wings/compare', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                minLat, minLng, maxLat, maxLng,
                periodAStart, periodAEnd, periodBStart, periodBEnd,
                resolution, timeframe
            })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Comparison failed.');

        lastComparisonPayload = data;
        const { periodA, periodB, comparison } = data;
        document.getElementById('cmp-hours-a').textContent = `${periodA.summary.totalHours.toFixed(1)} hrs`;
        document.getElementById('cmp-hours-b').textContent = `${periodB.summary.totalHours.toFixed(1)} hrs`;
        setBadge('cmp-hours-delta', formatDeltaText(comparison.totalHours, ' hrs'), comparison.totalHours.direction);
        document.getElementById('cmp-vessels-a').textContent = periodA.summary.uniqueVessels;
        document.getElementById('cmp-vessels-b').textContent = periodB.summary.uniqueVessels;
        setBadge('cmp-vessels-delta', formatDeltaText(comparison.uniqueVessels), comparison.uniqueVessels.direction);
        document.getElementById('cmp-cells-a').textContent = periodA.summary.activeCells;
        document.getElementById('cmp-cells-b').textContent = periodB.summary.activeCells;
        setBadge('cmp-cells-delta', formatDeltaText(comparison.activeCells), comparison.activeCells.direction);
        document.getElementById('cmp-gear-a').textContent = periodA.summary.topGear;
        document.getElementById('cmp-gear-b').textContent = periodB.summary.topGear;
        const gearChanged = periodA.summary.topGear !== periodB.summary.topGear;
        setBadge('cmp-gear-note', gearChanged ? 'Dominant gear shifted' : 'Unchanged top gear', gearChanged ? 'up' : 'flat');

        renderComparisonChart(comparison.gearBreakdown);
        renderBreakdownTable();
        results.classList.remove('hidden');
        ['plot-period-a-btn', 'plot-period-b-btn', 'export-compare-csv-btn'].forEach(id => {
            document.getElementById(id).disabled = false;
        });
        status.textContent =
            `Compared Period A (${periodA.startDate} to ${periodA.endDate}, ${periodA.days}d) vs Period B (${periodB.startDate} to ${periodB.endDate}, ${periodB.days}d).`;
    } catch (error) {
        status.textContent = `Error: ${error.message}`;
    } finally {
        submitButton.disabled = false;
    }
});
