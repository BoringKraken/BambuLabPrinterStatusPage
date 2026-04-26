// Configuration - Update these values with your Home Assistant details
const config = {
    // Use local proxy instead of direct Home Assistant URL
    haUrl: 'http://localhost:8000',
    // Your printer device ID
    printerDeviceId: '0948BB551000799',
    // Update interval in milliseconds (default: 10 seconds)
    updateInterval: 10000
};

// DOM Elements
const elements = {
    printerName: document.getElementById('printer-name'),
    statusIcon: document.getElementById('status-icon'),
    progressFill: document.getElementById('progress-fill'),
    progressPercent: document.getElementById('progress-percent-text'),
    timeRemaining: document.getElementById('time-remaining'),
    currentLayer: document.getElementById('current-layer'),
    totalLayers: document.getElementById('total-layers'),
    nozzleTemp: document.getElementById('nozzle-temp'),
    bedTemp: document.getElementById('bed-temp'),
    chamberTemp: document.getElementById('chamber-temp'),
    coolingFan: document.getElementById('cooling-fan'),
    heatbreakFan: document.getElementById('heatbreak-fan'),
    coverImage: document.getElementById('cover-image'),
    amsContainer: document.getElementById('ams-container')
};

// Cache for entity IDs
let entityCache = {};

// Cache for Spoolman data
let spoolmanCache = null;
let spoolmanCacheTime = 0;
const SPOOLMAN_CACHE_DURATION = 30000; // 30 seconds

// Cache for last successful AMS HTML to prevent flicker on transient failures
let lastAmsHtml = '';
let lastAmsHtmlTime = 0;
const AMS_HTML_CACHE_DURATION = 60000; // 60 seconds

// Watchdog: track last successful data update to detect stale Streamlabs cache
let lastSuccessfulUpdate = 0;
const STALE_THRESHOLD = 30000; // 30 seconds

// Format time in seconds to HH:MM:SS
function formatTime(seconds) {
    if (isNaN(seconds) || seconds === 0) return '--:--:--';
    
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    
    return [h, m, s]
        .map(v => v < 10 ? '0' + v : v)
        .filter((v, i) => v !== '00' || i > 0)
        .join(':');
}

// Get entity state from Home Assistant (via proxy) with retries
async function getEntityState(entityId, retries = 2) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const response = await fetch(`${config.haUrl}/api/states/${entityId}`);

            if (response.ok) return await response.json();
            if (response.status >= 500 && attempt < retries) {
                await new Promise(r => setTimeout(r, 500));
                continue;
            }
            return null;
        } catch (error) {
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, 500));
                continue;
            }
            console.error(`Error fetching ${entityId} after ${retries + 1} attempts:`, error);
            return null;
        }
    }
    return null;
}

// Find all entities for the printer
async function findPrinterEntities() {
    if (Object.keys(entityCache).length > 0) return entityCache;
    
    try {
        console.log('Fetching entities from:', `${config.haUrl}/api/states`);
        const response = await fetch(`${config.haUrl}/api/states`, {
            headers: {
                'Authorization': `Bearer ${config.accessToken}`,
                'Content-Type': 'application/json'
            }
        });
        
        if (!response.ok) {
            console.error(`HTTP Error: ${response.status} ${response.statusText}`);
            throw new Error(`Failed to fetch entities: ${response.status}`);
        }
        
        const entities = await response.json();
        console.log(`Total entities: ${entities.length}`);
        
        // Filter for Bambu Lab entities related to our printer
        const printerEntities = entities.filter(e => 
            e.entity_id.includes(config.printerDeviceId) || 
            e.entity_id.includes('bambu') ||
            e.entity_id.includes('h2d')
        );
        
        console.log(`Found ${printerEntities.length} Bambu Lab entities`);
        
        // Map common entity types
        printerEntities.forEach(entity => {
            const id = entity.entity_id;
            console.log(`Processing entity: ${id} = ${entity.state}`);
            
            if (id.includes('print_progress')) entityCache.progress = id;
            else if (id.includes('remaining_time')) entityCache.timeRemaining = id;
            else if (id.includes('current_layer')) entityCache.currentLayer = id;
            else if (id.includes('total_layer')) entityCache.totalLayers = id;
            else if (id.includes('nozzle_temperature') && !id.includes('target') && !id.includes('left') && !id.includes('right')) entityCache.nozzleTemp = id;
            else if (id.includes('bed_temperature') && !id.includes('target')) entityCache.bedTemp = id;
            else if (id.includes('active_tray')) entityCache.activeTray = id;
            else if (id.includes('ams') && id.includes('tray')) entityCache[id] = id;
        });
        
        // Also look for Spoolman entities
        const allEntities = await fetch(`${config.haUrl}/api/states`).then(r => r.json());
        const spoolmanEntities = allEntities.filter(e => e.entity_id.includes('spoolman'));
        console.log('Found Spoolman entities:', spoolmanEntities.length);
        spoolmanEntities.forEach(entity => {
            entityCache[entity.entity_id] = entity.entity_id;
        });
        
        console.log('Entity cache:', entityCache);
        return entityCache;
    } catch (error) {
        console.error('Error finding entities:', error);
        elements.amsContainer.innerHTML = `<div class="no-data">Error: ${error.message}</div>`;
        return {};
    }
}

// Update status icon based on printer state
function updateStatusIcon(state) {
    const icons = {
        'printing': '▶',
        'paused': '⏸',
        'idle': '⏹',
        'error': '⚠',
        'offline': '⚫'
    };
    
    const icon = icons[state?.toLowerCase()] || '?';
    elements.statusIcon.textContent = icon;
}

// Get cover image URL from Home Assistant
async function getCoverImage() {
    try {
        // Get the image entity state which contains the URL
        const response = await fetch(`${config.haUrl}/api/states/image.h2d_0948bb551000799_cover_image`);
        
        if (response.ok) {
            const data = await response.json();
            // The image URL is typically in the entity_picture attribute or we construct it
            if (data.attributes && data.attributes.entity_picture) {
                return `${config.haUrl}${data.attributes.entity_picture}`;
            }
            // Alternative: construct the URL from the entity ID
            return `${config.haUrl}/api/image/serve/image.h2d_0948bb551000799_cover_image/original`;
        }
        return null;
    } catch (error) {
        console.error('Error fetching cover image:', error);
        return null;
    }
}

// Update printer data
async function updatePrinterData() {
    try {
        const entities = await findPrinterEntities();
        
        // Fetch all relevant data in parallel
        const [progress, timeRemaining, currentLayer, totalLayers, nozzleTemp, bedTemp, chamberTemp, coolingFan, heatbreakFan, coverImageEntity] = await Promise.all([
            entities.progress ? getEntityState(entities.progress) : null,
            entities.timeRemaining ? getEntityState(entities.timeRemaining) : null,
            entities.currentLayer ? getEntityState(entities.currentLayer) : null,
            entities.totalLayers ? getEntityState(entities.totalLayers) : null,
            entities.nozzleTemp ? getEntityState(entities.nozzleTemp) : null,
            entities.bedTemp ? getEntityState(entities.bedTemp) : null,
            getEntityState('sensor.h2d_0948bb551000799_chamber_temperature'),
            getEntityState('sensor.h2d_0948bb551000799_cooling_fan_speed'),
            getEntityState('sensor.h2d_0948bb551000799_heatbreak_fan_speed'),
            getCoverImage()
        ]);
        
        // Update progress
        if (progress) {
            const value = parseFloat(progress.state) || 0;
            elements.progressFill.style.width = `${value}%`;
            elements.progressPercent.textContent = `${Math.round(value)}%`;
        }
        
        // Update time remaining
        if (timeRemaining) {
            const seconds = parseInt(timeRemaining.state) || 0;
            elements.timeRemaining.textContent = formatTime(seconds);
        }
        
        // Update layers
        if (currentLayer) elements.currentLayer.textContent = currentLayer.state || '--';
        if (totalLayers) elements.totalLayers.textContent = totalLayers.state || '--';
        
        // Update temperatures
        if (nozzleTemp) {
            const nozzleValue = parseFloat(nozzleTemp.state);
            elements.nozzleTemp.textContent = !isNaN(nozzleValue) ? Math.round(nozzleValue) : '--';
        }
        if (bedTemp) {
            const bedValue = parseFloat(bedTemp.state);
            elements.bedTemp.textContent = !isNaN(bedValue) ? Math.round(bedValue) : '--';
        }
        if (chamberTemp) {
            const chamberValue = parseFloat(chamberTemp.state);
            elements.chamberTemp.textContent = !isNaN(chamberValue) ? Math.round(chamberValue) : '--';
        }
        
        // Update fan speeds
        if (coolingFan) {
            const coolingValue = parseInt(coolingFan.state) || 0;
            elements.coolingFan.textContent = coolingValue;
        }
        if (heatbreakFan) {
            const heatbreakValue = parseInt(heatbreakFan.state) || 0;
            elements.heatbreakFan.textContent = heatbreakValue;
        }
        
        // Update cover image
        if (coverImageEntity) {
            elements.coverImage.src = coverImageEntity;
        }
        
        // Fetch Spoolman data before updating AMS display
        await getSpoolmanData(entities);
        
        // Update AMS data
        await updateAmsDisplay(entities);

        // Mark update as successful for stale-cache watchdog
        lastSuccessfulUpdate = Date.now();

    } catch (error) {
        console.error('Error updating printer data:', error);
        // Preserve last good AMS data instead of clearing it on transient failures
        if (!lastAmsHtml && elements.amsContainer.innerHTML === '') {
            elements.amsContainer.innerHTML = '<div class="no-data">Loading AMS data...</div>';
        }
    }
}

// Get Spoolman data (cached)
async function getSpoolmanData(entities) {
    const now = Date.now();
    
    // Return cached data if still valid
    if (spoolmanCache && (now - spoolmanCacheTime) < SPOOLMAN_CACHE_DURATION) {
        console.log('Using cached Spoolman data');
        return spoolmanCache;
    }
    
    console.log('Fetching fresh Spoolman data...');
    
    // Fetch all spoolman spool data
    const spoolIds = Object.values(entities)
        .filter(id => typeof id === 'string' && id.match(/sensor\.spoolman_spool_\d+$/));
    
    console.log(`Found ${spoolIds.length} Spoolman spool entities`);
    
    const spools = [];
    for (const spoolId of spoolIds) {
        const spoolData = await getEntityState(spoolId);
        if (spoolData && spoolData.attributes) {
            console.log('Raw spool data:', JSON.stringify(spoolData, null, 2)); // Log full spool data
            
            // Try different possible locations for the color hex
            let colorHex = spoolData.attributes.color_hex || 
                          spoolData.attributes.color || 
                          spoolData.attributes.filament_color_hex || 
                          '#666666';
                          
            console.log(`Raw color hex for ${spoolId}:`, colorHex);
            
            // Ensure color hex is a string and handle different formats
            if (colorHex) {
                colorHex = String(colorHex).trim();
                // Remove any '#' if present and re-add it later for consistency
                colorHex = colorHex.startsWith('#') ? colorHex.substring(1) : colorHex;
                
                // Handle different hex formats
                if (colorHex.length === 3) { // RGB -> RRGGBB
                    colorHex = colorHex.split('').map(c => c + c).join('');
                }
                
                // Add alpha channel if missing
                if (colorHex.length === 6) {
                    colorHex += 'ff'; // Add full opacity
                }
                
                // Add # prefix
                colorHex = '#' + colorHex.toLowerCase();
            } else {
                colorHex = '#666666ff';
            }
            
            const spool = {
                id: spoolId,
                location: spoolData.attributes.location || 'Unknown',
                colorHex: colorHex,
                filamentName: spoolData.attributes.filament_name || spoolData.attributes.name || 'Unknown Filament',
                rawData: spoolData.attributes // Store all attributes for debugging
            };
            spools.push(spool);
            console.log(`Spool: ${spoolId} - Location: ${spool.location}, Color: ${spool.colorHex}, Name: ${spool.filamentName}`);
        }
    }
    
    // Cache the data
    spoolmanCache = spools;
    spoolmanCacheTime = now;
    console.log(`Cached ${spools.length} Spoolman spools`);
    
    return spools;
}

// Get color name and hex from Spoolman based on hex color and location
async function getColorNameFromSpoolman(hexColor, location, entities) {
    if (!spoolmanCache) return null;
    
    // Convert hex to lowercase and remove # and FF (alpha) for comparison
    const targetHex = hexColor ? hexColor.toLowerCase().replace('#', '').replace('ff', '') : '';
    
    // Find matching spool by location and color
    let match = spoolmanCache.find(spool => {
        if (spool.location !== location) return false;
        if (!spool.colorHex) return false;
        
        const spoolHex = spool.colorHex.toLowerCase().replace('#', '').replace('ff', '');
        return spoolHex === targetHex;
    });
    
    if (match) {
        return { 
            name: match.filamentName, 
            colorHex: match.colorHex 
        };
    }
    
    // Fallback: try matching by color alone if location-based match fails
    match = spoolmanCache.find(spool => {
        if (!spool.colorHex) return false;
        
        const spoolHex = spool.colorHex.toLowerCase().replace('#', '').replace('ff', '');
        return spoolHex === targetHex;
    });
    
    if (match) {
        return { 
            name: match.filamentName, 
            colorHex: match.colorHex 
        };
    }
    
    return null;
}

// Update AMS display
async function updateAmsDisplay(entities) {
    let html = '';
    
    // Get all AMS tray entities (these contain material names)
    const amsTrayEntities = Object.entries(entities)
        .filter(([key]) => key.includes('ams') && key.includes('tray'))
        .map(([, id]) => id);
    
    if (amsTrayEntities.length === 0) {
        elements.amsContainer.innerHTML = '<div class="no-data">No AMS data available</div>';
        return;
    }
    
    // Fetch all AMS tray data
    const amsData = await Promise.all(
        amsTrayEntities.map(id => getEntityState(id))
    );
    
    console.log('AMS Tray Data:', amsData);
    
    // Group by unit number
    const amsByUnit = {};
    amsData.forEach((data, idx) => {
        if (!data) return;
        
        const entityId = amsTrayEntities[idx];
        // Extract unit number from entity ID (e.g., "sensor.h2d_0948bb551000799_ams_1_tray_1")
        // Handle both "ams_1_tray_1" and "ams_128_tray_1_2" patterns
        const unitMatch = entityId.match(/ams_(\d+)_tray/);
        const trayMatch = entityId.match(/tray_(\d+)/);
        
        if (unitMatch && trayMatch) {
            const unit = unitMatch[1];
            const tray = parseInt(trayMatch[1]);
            
            if (!amsByUnit[unit]) amsByUnit[unit] = {};
            amsByUnit[unit][tray] = data;
        }
    });
    
    console.log('AMS by unit:', amsByUnit);
    
    // Build HTML for each unit
    const unitKeys = Object.keys(amsByUnit).sort((a, b) => parseInt(a) - parseInt(b));
    
    // Separate regular AMS and AMS-HT units
    const regularUnits = unitKeys.filter(u => parseInt(u) < 128);
    const htUnits = unitKeys.filter(u => parseInt(u) >= 128);
    
    // Render regular AMS units
    for (const unit of regularUnits) {
        const trays = amsByUnit[unit];
        
        // Generate label based on unit number
        let unitLabel = '';
        const unitNum = parseInt(unit);
        if (unitNum <= 4) {
            // AMS 1-4 -> AMS-A, AMS-B, AMS-C, AMS-D
            unitLabel = `AMS-${String.fromCharCode(64 + unitNum)}`;
        } else {
            unitLabel = `AMS Unit ${unit}`;
        }
        
        // Count how many trays have filament
        let maxTrays = 0;
        for (let i = 1; i <= 4; i++) {
            if (trays[i] && trays[i].state && trays[i].state !== 'unknown' && trays[i].state !== '') {
                maxTrays = i;
            }
        }
        maxTrays = Math.min(maxTrays, 4);
        
        // Get AMS temperature and humidity if available
        let tempDisplay = '--';
        let humidityDisplay = '--';
        
        // Build entity IDs for this AMS unit
        const tempEntityId = `sensor.h2d_0948bb551000799_ams_${unit}_temperature`;
        const tempEntityId2 = `sensor.h2d_0948bb551000799_ams_${unit}_temperature_2`;
        const humidityEntityId = `sensor.h2d_0948bb551000799_ams_${unit}_humidity`;
        const humidityEntityId2 = `sensor.h2d_0948bb551000799_ams_${unit}_humidity_2`;
        
        console.log(`\n=== AMS ${unitLabel} (unit=${unit}, unitNum=${unitNum}) ===`);
        console.log(`Looking for entities: ${tempEntityId} or ${tempEntityId2}`);
        
        // Try to fetch temperature
        let tempState = null;
        try {
            tempState = await getEntityState(tempEntityId).catch(() => null);
            if (!tempState) {
                tempState = await getEntityState(tempEntityId2).catch(() => null);
            }
        } catch (e) {
            console.log(`Error fetching temp for ${unitLabel}:`, e.message);
        }
        
        if (tempState) {
            const tempValue = parseFloat(tempState.state);
            tempDisplay = !isNaN(tempValue) ? Math.round(tempValue) : '--';
            console.log(`  ✓ Found temp: ${tempState.state} → ${tempDisplay}°C`);
        } else {
            console.log(`  ✗ No temp entity found`);
        }
        
        // Try to fetch humidity
        let humidityState = null;
        try {
            humidityState = await getEntityState(humidityEntityId).catch(() => null);
            if (!humidityState) {
                humidityState = await getEntityState(humidityEntityId2).catch(() => null);
            }
        } catch (e) {
            console.log(`Error fetching humidity for ${unitLabel}:`, e.message);
        }
        
        if (humidityState) {
            const humidityValue = parseFloat(humidityState.state);
            humidityDisplay = !isNaN(humidityValue) ? Math.round(humidityValue) : '--';
            console.log(`  ✓ Found humidity: ${humidityState.state} → ${humidityDisplay}%`);
        } else {
            console.log(`  ✗ No humidity entity found`);
        }
        
        html += `<div class="ams-section">
            <div class="ams-title">${unitLabel} <span class="ams-stats">${tempDisplay}°C / ${humidityDisplay}%</span></div>`;

        if (maxTrays === 0) {
            html += `<div class="ams-empty">No Spools</div>`;
        } else {
            html += `<div class="ams-grid">`;
        }

        // Display only the trays that have filament
        for (let trayNum = 1; trayNum <= maxTrays; trayNum++) {
            const data = trays[trayNum];
            
            let materialName = 'Empty';
            let colorName = '';
            let color = '#666666';
            let percent = 0;
            let spoolmanMatch = null;
            
            if (data && data.state && data.state !== 'unknown' && data.state !== '') {
                materialName = data.state;
                color = data.attributes?.color || '#666666';
                
                // Try to get color name and hex from Spoolman first
                // Match by hex color and AMS location
                spoolmanMatch = await getColorNameFromSpoolman(color, unitLabel, entities);
                
                if (spoolmanMatch) {
                    colorName = spoolmanMatch.name;
                    // Use the color from Spoolman to ensure consistency
                    color = spoolmanMatch.colorHex;
                } else if (data.attributes?.color_name) {
                    colorName = data.attributes.color_name;
                } else if (data.attributes?.name) {
                    colorName = data.attributes.name;
                }
                
                // The 'remain' attribute contains the remaining percentage (0-100)
                if (data.attributes?.remain !== undefined) {
                    const remainVal = parseFloat(data.attributes.remain);
                    percent = !isNaN(remainVal) && remainVal >= 0 ? Math.round(remainVal) : 0;
                }
            }

            const isEmpty = materialName === 'Empty' || materialName === '';
            // Check if this is the currently active tray using the tray's own active attribute
            const isActive = !isEmpty && data?.attributes?.active === true;

            // Get the color from Spoolman if available
            let displayColor = color;
            if (spoolmanMatch && spoolmanMatch.colorHex) {
                displayColor = spoolmanMatch.colorHex;
            } else if (!isEmpty && color === '#666666') {
                // If no Spoolman match and using default gray, try to infer color from material name
                // This is a fallback for when Spoolman data isn't available
                displayColor = color;
            }

            html += `
                <div class="ams-tray${isActive ? ' active' : ''}${isEmpty ? ' empty' : ''}">
                    <div class="ams-tray-box">
                        <div class="spool-side"></div>
                        <div class="spool-center">
                            <div class="ams-pattern stripes" style="color: ${displayColor}; width: ${percent}%"></div>
                            <div class="ams-percent">${percent}%</div>
                        </div>
                        <div class="spool-side"></div>
                    </div>
                    <div class="ams-material-name">${colorName ? colorName + '<br/>' + materialName : materialName}</div>
                </div>
            `;
        }

        html += `</div></div>`;
    }

    // Render AMS-HT units horizontally
    if (htUnits.length > 0) {
        html += `<div class="ams-section">
            <div class="ams-title">AMS-HT</div>
            <div class="ams-grid-ht">`;
        
        for (const unit of htUnits) {
            const trays = amsByUnit[unit];
            const unitNum = parseInt(unit);
            const htIndex = unitNum - 128;
            const unitLabel = `AMS-HT-${String.fromCharCode(65 + htIndex)}`;
            
            // Count how many trays have filament
            let maxTrays = 0;
            for (let i = 1; i <= 4; i++) {
                if (trays[i] && trays[i].state && trays[i].state !== 'unknown' && trays[i].state !== '') {
                    maxTrays = i;
                }
            }
            maxTrays = Math.min(maxTrays, 4);
            
            // Get AMS-HT temperature and humidity if available
            let tempDisplay = '--';
            let humidityDisplay = '--';
            
            // Build entity IDs for this AMS-HT unit
            const tempEntityId = `sensor.h2d_0948bb551000799_ams_${unit}_temperature`;
            const tempEntityId2 = `sensor.h2d_0948bb551000799_ams_${unit}_temperature_2`;
            const humidityEntityId = `sensor.h2d_0948bb551000799_ams_${unit}_humidity`;
            const humidityEntityId2 = `sensor.h2d_0948bb551000799_ams_${unit}_humidity_2`;
            
            // Try to fetch temperature
            let tempState = null;
            try {
                tempState = await getEntityState(tempEntityId).catch(() => null);
                if (!tempState) {
                    tempState = await getEntityState(tempEntityId2).catch(() => null);
                }
            } catch (e) {
                console.log(`Error fetching temp for ${unitLabel}:`, e.message);
            }
            
            if (tempState) {
                const tempValue = parseFloat(tempState.state);
                tempDisplay = !isNaN(tempValue) ? Math.round(tempValue) : '--';
            }
            
            // Try to fetch humidity
            let humidityState = null;
            try {
                humidityState = await getEntityState(humidityEntityId).catch(() => null);
                if (!humidityState) {
                    humidityState = await getEntityState(humidityEntityId2).catch(() => null);
                }
            } catch (e) {
                console.log(`Error fetching humidity for ${unitLabel}:`, e.message);
            }
            
            if (humidityState) {
                const humidityValue = parseFloat(humidityState.state);
                humidityDisplay = !isNaN(humidityValue) ? Math.round(humidityValue) : '--';
            }
            
            html += `<div class="ams-ht-unit">
                <div class="ams-ht-title">${unitLabel} <span class="ams-stats">${tempDisplay}°C / ${humidityDisplay}%</span></div>`;

            if (maxTrays === 0) {
                html += `<div class="ams-empty">No Spools</div>`;
            } else {
                html += `<div class="ams-grid">`;
            }

            // Display only the trays that have filament
            for (let trayNum = 1; trayNum <= maxTrays; trayNum++) {
                const data = trays[trayNum];
                
                let materialName = 'Empty';
                let colorName = '';
                let color = '#666666';
                let percent = 0;
                let spoolmanMatch = null;
                
                if (data && data.state && data.state !== 'unknown' && data.state !== '') {
                    materialName = data.state;
                    color = data.attributes?.color || '#666666';
                    
                    // Try to get color name and hex from Spoolman first
                    // Match by hex color and AMS location
                    spoolmanMatch = await getColorNameFromSpoolman(color, unitLabel, entities);
                    
                    if (spoolmanMatch) {
                        colorName = spoolmanMatch.name;
                        // Use the color from Spoolman to ensure consistency
                        color = spoolmanMatch.colorHex;
                    } else if (data.attributes?.color_name) {
                        colorName = data.attributes.color_name;
                    } else if (data.attributes?.name) {
                        colorName = data.attributes.name;
                    }
                    
                    // The 'remain' attribute contains the remaining percentage (0-100)
                    if (data.attributes?.remain !== undefined) {
                        const remainVal = parseFloat(data.attributes.remain);
                        percent = !isNaN(remainVal) && remainVal >= 0 ? Math.round(remainVal) : 0;
                    }
                }
                
                const isEmpty = materialName === 'Empty' || materialName === '';
                // Check if this is the currently active tray using the tray's own active attribute
                const isActive = !isEmpty && data?.attributes?.active === true;

                // Get the color from Spoolman if available
                let displayColor = color;
                if (spoolmanMatch && spoolmanMatch.colorHex) {
                    displayColor = spoolmanMatch.colorHex;
                } else if (!isEmpty && color === '#666666') {
                    // If no Spoolman match and using default gray, try to infer color from material name
                    // This is a fallback for when Spoolman data isn't available
                    displayColor = color;
                }

                html += `
                    <div class="ams-tray${isActive ? ' active' : ''}${isEmpty ? ' empty' : ''}">
                        <div class="ams-tray-box">
                            <div class="spool-side"></div>
                            <div class="spool-center">
                                <div class="ams-pattern stripes" style="color: ${displayColor}; width: ${percent}%"></div>
                                <div class="ams-percent">${percent}%</div>
                            </div>
                            <div class="spool-side"></div>
                        </div>
                        <div class="ams-material-name">${colorName ? colorName + '<br/>' + materialName : materialName}</div>
                    </div>
                `;
            }
            
            html += `</div></div>`;
        }
        
        html += `</div></div>`;
    }
    
    if (html) {
        lastAmsHtml = html;
        lastAmsHtmlTime = Date.now();
        try {
            localStorage.setItem('bambu_ams_html', html);
            localStorage.setItem('bambu_ams_time', String(lastAmsHtmlTime));
        } catch (e) { /* ignore storage errors */ }
        elements.amsContainer.innerHTML = html;
    } else if (lastAmsHtml && (Date.now() - lastAmsHtmlTime) < AMS_HTML_CACHE_DURATION) {
        console.log('AMS fetch returned empty; preserving last known data');
    } else {
        elements.amsContainer.innerHTML = '<div class="no-data">No AMS data available</div>';
    }
}

// Initialize the widget
async function init() {
    elements.printerName.textContent = 'Bambu Lab H2D';

    // Restore cached AMS HTML so it renders instantly on reload
    try {
        const cachedHtml = localStorage.getItem('bambu_ams_html');
        const cachedTime = localStorage.getItem('bambu_ams_time');
        if (cachedHtml && cachedTime) {
            lastAmsHtml = cachedHtml;
            lastAmsHtmlTime = parseInt(cachedTime, 10);
            elements.amsContainer.innerHTML = cachedHtml;
        }
    } catch (e) { /* ignore storage errors */ }

    // Initial fetch (will update in place once fresh data arrives)
    await updatePrinterData();

    // Update at regular intervals
    setInterval(updatePrinterData, config.updateInterval);

    // Watchdog: reload page if Streamlabs has cached stale data
    setInterval(() => {
        if (lastSuccessfulUpdate > 0 && (Date.now() - lastSuccessfulUpdate) > STALE_THRESHOLD) {
            console.warn('Watchdog: no successful update for 30s, forcing reload');
            window.location.reload();
        }
    }, 10000); // check every 10 seconds
}

// Start when page loads
window.addEventListener('DOMContentLoaded', init);
