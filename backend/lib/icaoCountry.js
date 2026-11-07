/**
 * Aviation reference lookups for enriching live ADS-B & OpenSky telemetry:
 * - ICAO 24-bit hex address -> Country of registration (ICAO Annex 10 Vol III)
 * - Tail registration prefix -> Country fallback
 * - ADS-B emitter category (A1-C3) -> OpenSky numeric category (0-17)
 * - ICAO aircraft type designator (e.g. B738, A359) -> Human-readable model
 * - ICAO 3-letter callsign prefix (e.g. UAL, DLH, THY) -> Airline name
 */

// Sorted non-overlapping [startHex, endHex, countryName] ranges for binary search.
const ICAO_HEX_RANGES = [
    [0x004000, 0x0043FF, 'Zimbabwe'],
    [0x006000, 0x006FFF, 'Mozambique'],
    [0x008000, 0x00FFFF, 'South Africa'],
    [0x010000, 0x017FFF, 'Egypt'],
    [0x018000, 0x01FFFF, 'Libya'],
    [0x020000, 0x027FFF, 'Morocco'],
    [0x028000, 0x02FFFF, 'Tunisia'],
    [0x030000, 0x0303FF, 'Botswana'],
    [0x034000, 0x034FFF, 'Cameroon'],
    [0x038000, 0x038FFF, 'Congo'],
    [0x03E000, 0x03EFFF, 'Gabon'],
    [0x040000, 0x040FFF, 'Ethiopia'],
    [0x044000, 0x044FFF, 'Ghana'],
    [0x048000, 0x048FFF, 'Guinea'],
    [0x04C000, 0x04CFFF, 'Kenya'],
    [0x050000, 0x050FFF, 'Nigeria'],
    [0x054000, 0x054FFF, 'Uganda'],
    [0x060000, 0x0603FF, 'Tanzania'],
    [0x06A000, 0x06AFFF, 'Qatar'],
    [0x070000, 0x070FFF, 'Senegal'],
    [0x07A000, 0x07A3FF, 'Mauritius'],
    [0x080000, 0x080FFF, 'Rwanda'],
    [0x08A000, 0x08AFFF, 'Zambia'],
    [0x090000, 0x0903FF, 'Angola'],
    [0x096000, 0x0963FF, 'Cabo Verde'],
    [0x09A000, 0x09AFFF, 'Gambia'],
    [0x0A0000, 0x0A7FFF, 'Algeria'],
    [0x0A8000, 0x0A8FFF, 'Bahamas'],
    [0x0AA000, 0x0AA3FF, 'Barbados'],
    [0x0AC000, 0x0ACFFF, 'Colombia'],
    [0x0AE000, 0x0AEFFF, 'Costa Rica'],
    [0x0B0000, 0x0B0FFF, 'Cuba'],
    [0x0B2000, 0x0B2FFF, 'El Salvador'],
    [0x0B4000, 0x0B4FFF, 'Guatemala'],
    [0x0B8000, 0x0B8FFF, 'Haiti'],
    [0x0BA000, 0x0BAFFF, 'Honduras'],
    [0x0BE000, 0x0BEFFF, 'Jamaica'],
    [0x0C2000, 0x0C2FFF, 'Panama'],
    [0x0C4000, 0x0C4FFF, 'Dominican Republic'],
    [0x0C6000, 0x0C6FFF, 'Trinidad and Tobago'],
    [0x0D0000, 0x0D7FFF, 'Mexico'],
    [0x0D8000, 0x0DFFFF, 'Venezuela'],
    [0x100000, 0x1FFFFF, 'Russia'],
    [0x201000, 0x2013FF, 'Namibia'],
    [0x202000, 0x2023FF, 'Eritrea'],
    [0x300000, 0x33FFFF, 'Italy'],
    [0x340000, 0x37FFFF, 'Spain'],
    [0x380000, 0x3BFFFF, 'France'],
    [0x3C0000, 0x3FFFFF, 'Germany'],
    [0x400000, 0x43FFFF, 'United Kingdom'],
    [0x440000, 0x447FFF, 'Austria'],
    [0x448000, 0x44FFFF, 'Belgium'],
    [0x450000, 0x457FFF, 'Bulgaria'],
    [0x458000, 0x45FFFF, 'Denmark'],
    [0x460000, 0x467FFF, 'Finland'],
    [0x468000, 0x46FFFF, 'Greece'],
    [0x470000, 0x477FFF, 'Hungary'],
    [0x478000, 0x47FFFF, 'Norway'],
    [0x480000, 0x487FFF, 'Netherlands'],
    [0x488000, 0x48FFFF, 'Poland'],
    [0x490000, 0x497FFF, 'Portugal'],
    [0x498000, 0x49FFFF, 'Czechia'],
    [0x4A0000, 0x4A7FFF, 'Romania'],
    [0x4A8000, 0x4AFFFF, 'Sweden'],
    [0x4B0000, 0x4B7FFF, 'Switzerland'],
    [0x4B8000, 0x4BFFFF, 'Turkey'],
    [0x4C0000, 0x4C7FFF, 'Serbia'],
    [0x4C8000, 0x4C83FF, 'Cyprus'],
    [0x4CA000, 0x4CAFFF, 'Ireland'],
    [0x4CC000, 0x4CCFFF, 'Iceland'],
    [0x4D0000, 0x4D03FF, 'Luxembourg'],
    [0x4D2000, 0x4D23FF, 'Malta'],
    [0x4D4000, 0x4D43FF, 'Monaco'],
    [0x500000, 0x5003FF, 'San Marino'],
    [0x501000, 0x5013FF, 'Albania'],
    [0x501C00, 0x501FFF, 'Croatia'],
    [0x502C00, 0x502FFF, 'Latvia'],
    [0x503C00, 0x503FFF, 'Lithuania'],
    [0x504C00, 0x504FFF, 'Moldova'],
    [0x505C00, 0x505FFF, 'Slovakia'],
    [0x506C00, 0x506FFF, 'Slovenia'],
    [0x507C00, 0x507FFF, 'Uzbekistan'],
    [0x508000, 0x50FFFF, 'Ukraine'],
    [0x510000, 0x5103FF, 'Belarus'],
    [0x511000, 0x5113FF, 'Estonia'],
    [0x512000, 0x5123FF, 'North Macedonia'],
    [0x513000, 0x5133FF, 'Bosnia and Herzegovina'],
    [0x514000, 0x5143FF, 'Georgia'],
    [0x515000, 0x5153FF, 'Tajikistan'],
    [0x516000, 0x5163FF, 'Montenegro'],
    [0x600000, 0x6003FF, 'Armenia'],
    [0x600800, 0x600BFF, 'Azerbaijan'],
    [0x601000, 0x6013FF, 'Kyrgyzstan'],
    [0x601800, 0x601BFF, 'Turkmenistan'],
    [0x680000, 0x6803FF, 'Bhutan'],
    [0x681000, 0x6813FF, 'Micronesia'],
    [0x682000, 0x6823FF, 'Mongolia'],
    [0x683000, 0x6833FF, 'Kazakhstan'],
    [0x684000, 0x6843FF, 'Palau'],
    [0x700000, 0x700FFF, 'Afghanistan'],
    [0x702000, 0x702FFF, 'Bangladesh'],
    [0x704000, 0x704FFF, 'Myanmar'],
    [0x706000, 0x706FFF, 'Kuwait'],
    [0x708000, 0x708FFF, 'Laos'],
    [0x70A000, 0x70AFFF, 'Nepal'],
    [0x70C000, 0x70C3FF, 'Oman'],
    [0x70E000, 0x70EFFF, 'Cambodia'],
    [0x710000, 0x717FFF, 'Saudi Arabia'],
    [0x718000, 0x71FFFF, 'South Korea'],
    [0x720000, 0x727FFF, 'North Korea'],
    [0x728000, 0x72FFFF, 'Iraq'],
    [0x730000, 0x737FFF, 'Iran'],
    [0x738000, 0x73FFFF, 'Israel'],
    [0x740000, 0x747FFF, 'Jordan'],
    [0x748000, 0x74FFFF, 'Lebanon'],
    [0x750000, 0x757FFF, 'Malaysia'],
    [0x758000, 0x75FFFF, 'Philippines'],
    [0x760000, 0x767FFF, 'Pakistan'],
    [0x768000, 0x76FFFF, 'Singapore'],
    [0x770000, 0x777FFF, 'Sri Lanka'],
    [0x778000, 0x77FFFF, 'Syria'],
    [0x780000, 0x7BFFFF, 'China'],
    [0x7C0000, 0x7FFFFF, 'Australia'],
    [0x800000, 0x83FFFF, 'India'],
    [0x840000, 0x87FFFF, 'Japan'],
    [0x880000, 0x887FFF, 'Thailand'],
    [0x888000, 0x88FFFF, 'Vietnam'],
    [0x890000, 0x890FFF, 'Yemen'],
    [0x894000, 0x894FFF, 'Bahrain'],
    [0x895000, 0x8953FF, 'Brunei'],
    [0x896000, 0x896FFF, 'United Arab Emirates'],
    [0x897000, 0x8973FF, 'Solomon Islands'],
    [0x898000, 0x898FFF, 'Papua New Guinea'],
    [0x899000, 0x8993FF, 'Taiwan'],
    [0x8A0000, 0x8A7FFF, 'Indonesia'],
    [0xA00000, 0xAFFFFF, 'United States'],
    [0xC00000, 0xC3FFFF, 'Canada'],
    [0xC80000, 0xC87FFF, 'New Zealand'],
    [0xC88000, 0xC88FFF, 'Fiji'],
    [0xE00000, 0xE3FFFF, 'Argentina'],
    [0xE40000, 0xE7FFFF, 'Brazil'],
    [0xE80000, 0xE80FFF, 'Chile'],
    [0xE84000, 0xE84FFF, 'Ecuador'],
    [0xE88000, 0xE88FFF, 'Paraguay'],
    [0xE8C000, 0xE8CFFF, 'Peru'],
    [0xE90000, 0xE90FFF, 'Uruguay'],
    [0xE94000, 0xE94FFF, 'Bolivia'],
];

const REGISTRATION_PREFIXES = [
    ['9V-', 'Singapore'], ['9M-', 'Malaysia'], ['9H-', 'Malta'], ['9K-', 'Kuwait'],
    ['A6-', 'United Arab Emirates'], ['A7-', 'Qatar'], ['A9C-', 'Bahrain'], ['A4O-', 'Oman'],
    ['B-', 'China'], ['C-', 'Canada'], ['CC-', 'Chile'], ['CN-', 'Morocco'], ['CS-', 'Portugal'],
    ['D-', 'Germany'], ['EC-', 'Spain'], ['EI-', 'Ireland'], ['EP-', 'Iran'], ['ES-', 'Estonia'],
    ['ET-', 'Ethiopia'], ['F-', 'France'], ['G-', 'United Kingdom'], ['HA-', 'Hungary'],
    ['HB-', 'Switzerland'], ['HC-', 'Ecuador'], ['HK-', 'Colombia'], ['HL', 'South Korea'],
    ['HS-', 'Thailand'], ['HZ-', 'Saudi Arabia'], ['I-', 'Italy'], ['JA', 'Japan'],
    ['JY-', 'Jordan'], ['LN-', 'Norway'], ['LV-', 'Argentina'], ['LX-', 'Luxembourg'],
    ['LY-', 'Lithuania'], ['LZ-', 'Bulgaria'], ['OE-', 'Austria'], ['OH-', 'Finland'],
    ['OK-', 'Czechia'], ['OM-', 'Slovakia'], ['OO-', 'Belgium'], ['OY-', 'Denmark'],
    ['PH-', 'Netherlands'], ['PK-', 'Indonesia'], ['PP-', 'Brazil'], ['PR-', 'Brazil'],
    ['PS-', 'Brazil'], ['PT-', 'Brazil'], ['RA-', 'Russia'], ['RP-', 'Philippines'],
    ['S5-', 'Slovenia'], ['SE-', 'Sweden'], ['SP-', 'Poland'], ['SU-', 'Egypt'],
    ['SX-', 'Greece'], ['TC-', 'Turkey'], ['TF-', 'Iceland'], ['UK-', 'Uzbekistan'],
    ['UR-', 'Ukraine'], ['VH-', 'Australia'], ['VN-', 'Vietnam'], ['VQ-', 'Bermuda'],
    ['VT-', 'India'], ['XA-', 'Mexico'], ['XB-', 'Mexico'], ['XC-', 'Mexico'],
    ['YL-', 'Latvia'], ['YR-', 'Romania'], ['YU-', 'Serbia'], ['YV-', 'Venezuela'],
    ['ZK-', 'New Zealand'], ['ZS-', 'South Africa'], ['4X-', 'Israel'], ['9A-', 'Croatia'],
];

/**
 * Binary-search lookup of registration country by 6-char ICAO24 hex.
 */
function getCountryByIcao24(icao24) {
    if (!icao24 || typeof icao24 !== 'string') return null;
    const cleaned = icao24.trim().toLowerCase();
    if (!/^[0-9a-f]{1,6}$/.test(cleaned)) return null;
    const value = parseInt(cleaned, 16);
    if (!Number.isFinite(value)) return null;

    let lo = 0;
    let hi = ICAO_HEX_RANGES.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const [start, end, country] = ICAO_HEX_RANGES[mid];
        if (value < start) {
            hi = mid - 1;
        } else if (value > end) {
            lo = mid + 1;
        } else {
            return country;
        }
    }
    return null;
}

/**
 * Fallback lookup by tail registration string (e.g. "N791CA", "TC-LGL").
 */
function getCountryByRegistration(reg) {
    if (!reg || typeof reg !== 'string') return null;
    const upper = reg.trim().toUpperCase();
    if (!upper) return null;

    if (/^N[0-9]/.test(upper)) return 'United States';
    for (const [prefix, country] of REGISTRATION_PREFIXES) {
        if (upper.startsWith(prefix)) return country;
    }
    return null;
}

/**
 * Resolve country from explicit string, ICAO24 hex, or tail registration.
 */
function resolveOriginCountry(explicitCountry, icao24, registration) {
    if (explicitCountry && typeof explicitCountry === 'string' && explicitCountry !== 'Unknown') {
        return explicitCountry;
    }
    return getCountryByIcao24(icao24) || getCountryByRegistration(registration) || null;
}

/**
 * Convert ADS-B emitter category string ("A1".."C3") into OpenSky numeric category (0..17).
 */
function adsbCategoryToOpenSky(cat) {
    if (typeof cat === 'number' && Number.isFinite(cat)) return cat;
    if (typeof cat !== 'string') return 0;
    const map = {
        A0: 1,
        A1: 2,  // Light (< 15,500 lbs)
        A2: 3,  // Small (15,500 - 75,000 lbs)
        A3: 4,  // Large (75,000 - 300,000 lbs)
        A4: 5,  // High Vortex Large (B-757)
        A5: 6,  // Heavy (> 300,000 lbs)
        A6: 7,  // High Performance
        A7: 8,  // Rotorcraft
        B1: 9,  // Glider / Sailplane
        B2: 10, // Lighter-than-air
        B3: 11, // Parachutist / Skydiver
        B4: 12, // Ultralight / Hang-glider
        B6: 14, // UAV / Drone
        B7: 15, // Space Vehicle
        C1: 16, // Emergency Surface Vehicle
        C2: 17, // Service Surface Vehicle
        C3: 18, // Point Obstacle
    };
    return map[cat.trim().toUpperCase()] ?? 0;
}

const AIRCRAFT_MODELS = {
    A19N: 'Airbus A319neo',
    A20N: 'Airbus A320neo',
    A21N: 'Airbus A321neo',
    A318: 'Airbus A318',
    A319: 'Airbus A319',
    A320: 'Airbus A320',
    A321: 'Airbus A321',
    A332: 'Airbus A330-200',
    A333: 'Airbus A330-300',
    A338: 'Airbus A330-800neo',
    A339: 'Airbus A330-900neo',
    A343: 'Airbus A340-300',
    A346: 'Airbus A340-600',
    A359: 'Airbus A350-900',
    A35K: 'Airbus A350-1000',
    A388: 'Airbus A380-800',
    A306: 'Airbus A300-600',
    BCS1: 'Airbus A220-100',
    BCS3: 'Airbus A220-300',
    B37M: 'Boeing 737 MAX 7',
    B38M: 'Boeing 737 MAX 8',
    B39M: 'Boeing 737 MAX 9',
    B3XM: 'Boeing 737 MAX 10',
    B733: 'Boeing 737-300',
    B734: 'Boeing 737-400',
    B737: 'Boeing 737-700',
    B738: 'Boeing 737-800',
    B739: 'Boeing 737-900',
    B744: 'Boeing 747-400',
    B748: 'Boeing 747-8',
    B752: 'Boeing 757-200',
    B753: 'Boeing 757-300',
    B762: 'Boeing 767-200',
    B763: 'Boeing 767-300',
    B764: 'Boeing 767-400',
    B772: 'Boeing 777-200',
    B77L: 'Boeing 777-200LR',
    B773: 'Boeing 777-300',
    B77W: 'Boeing 777-300ER',
    B788: 'Boeing 787-8 Dreamliner',
    B789: 'Boeing 787-9 Dreamliner',
    B78X: 'Boeing 787-10 Dreamliner',
    E170: 'Embraer E170',
    E75S: 'Embraer E175',
    E75L: 'Embraer E175',
    E190: 'Embraer E190',
    E195: 'Embraer E195',
    E290: 'Embraer E190-E2',
    E295: 'Embraer E195-E2',
    CRJ2: 'Bombardier CRJ-200',
    CRJ7: 'Bombardier CRJ-700',
    CRJ9: 'Bombardier CRJ-900',
    CRJX: 'Bombardier CRJ-1000',
    AT72: 'ATR 72',
    AT75: 'ATR 72-500',
    AT76: 'ATR 72-600',
    AT45: 'ATR 42-500',
    AT46: 'ATR 42-600',
    DH8D: 'De Havilland Dash 8 Q400',
    PC12: 'Pilatus PC-12',
    PC24: 'Pilatus PC-24',
    C172: 'Cessna 172 Skyhawk',
    C208: 'Cessna 208 Caravan',
    C56X: 'Cessna Citation Excel',
    C68A: 'Cessna Citation Latitude',
    CL35: 'Bombardier Challenger 350',
    CL60: 'Bombardier Challenger 600',
    GLF5: 'Gulfstream V',
    GLF6: 'Gulfstream G650',
    GLEX: 'Bombardier Global Express',
    GL7T: 'Bombardier Global 7500',
    MD11: 'McDonnell Douglas MD-11',
    EC35: 'Airbus H135 Helicopter',
    EC45: 'Airbus H145 Helicopter',
    S76:  'Sikorsky S-76',
    AW39: 'Leonardo AW139',
};

function getAircraftModelName(typeCode) {
    if (!typeCode || typeof typeCode !== 'string') return null;
    const upper = typeCode.trim().toUpperCase();
    if (!upper) return null;
    return AIRCRAFT_MODELS[upper] ? `${AIRCRAFT_MODELS[upper]} (${upper})` : upper;
}

const AIRLINES = {
    AAL: 'American Airlines',
    ACA: 'Air Canada',
    aea: 'Air Europa',
    AEA: 'Air Europa',
    AEE: 'Aegean Airlines',
    AFL: 'Aeroflot',
    AFR: 'Air France',
    AIC: 'Air India',
    alk: 'SriLankan Airlines',
    ALK: 'SriLankan Airlines',
    AMX: 'Aeromexico',
    ANA: 'All Nippon Airways',
    ANZ: 'Air New Zealand',
    ASA: 'Alaska Airlines',
    AUA: 'Austrian Airlines',
    AVA: 'Avianca',
    AZA: 'ITA Airways',
    AZU: 'Azul Airlines',
    BAW: 'British Airways',
    BEL: 'Brussels Airlines',
    BER: 'Air Berlin',
    BOX: 'AeroLogic',
    BTI: 'airBaltic',
    CAL: 'China Airlines',
    CCA: 'Air China',
    CES: 'China Eastern',
    CFG: 'Condor',
    CHH: 'Hainan Airlines',
    CLX: 'Cargolux',
    CMP: 'Copa Airlines',
    CPA: 'Cathay Pacific',
    CSN: 'China Southern',
    CTN: 'Croatia Airlines',
    CYP: 'Cyprus Airways',
    DAH: 'Air Algerie',
    DAL: 'Delta Air Lines',
    DLH: 'Lufthansa',
    EIN: 'Aer Lingus',
    ELY: 'El Al',
    ETD: 'Etihad Airways',
    ETH: 'Ethiopian Airlines',
    EVA: 'EVA Air',
    EWG: 'Eurowings',
    EXS: 'Jet2',
    EZY: 'easyJet',
    EJU: 'easyJet Europe',
    EZS: 'easyJet Switzerland',
    FDX: 'FedEx Express',
    FFT: 'Frontier Airlines',
    FIN: 'Finnair',
    FDB: 'flydubai',
    GIA: 'Garuda Indonesia',
    GLO: 'GOL Linhas Aereas',
    GFA: 'Gulf Air',
    GTI: 'Atlas Air',
    HAL: 'Hawaiian Airlines',
    IBE: 'Iberia',
    IBS: 'Iberia Express',
    ICE: 'Icelandair',
    IGO: 'IndiGo',
    IRA: 'Iran Air',
    JAL: 'Japan Airlines',
    JBU: 'JetBlue Airways',
    JST: 'Jetstar',
    KAL: 'Korean Air',
    KLM: 'KLM Royal Dutch Airlines',
    KQA: 'Kenya Airways',
    LAN: 'LATAM Airlines',
    LGL: 'Luxair',
    LOT: 'LOT Polish Airlines',
    LZB: 'Bulgaria Air',
    MAS: 'Malaysia Airlines',
    MBU: 'Marabu Airlines',
    MEA: 'Middle East Airlines',
    MSR: 'EgyptAir',
    NAX: 'Norwegian',
    NSZ: 'Norwegian Sweden',
    NCR: 'National Airlines',
    NKS: 'Spirit Airlines',
    OMA: 'Oman Air',
    PAL: 'Philippine Airlines',
    PGT: 'Pegasus Airlines',
    PIA: 'Pakistan International Airlines',
    QFA: 'Qantas',
    QTR: 'Qatar Airways',
    RAM: 'Royal Air Maroc',
    RJA: 'Royal Jordanian',
    ROT: 'TAROM',
    RYR: 'Ryanair',
    RUK: 'Ryanair UK',
    SAS: 'Scandinavian Airlines',
    SIA: 'Singapore Airlines',
    SLK: 'SilkAir',
    SVA: 'Saudia',
    SWA: 'Southwest Airlines',
    SWR: 'SWISS',
    SXS: 'SunExpress',
    TAM: 'LATAM Brasil',
    TAP: 'TAP Air Portugal',
    THA: 'Thai Airways',
    THY: 'Turkish Airlines',
    TOM: 'TUI Airways',
    TRA: 'Transavia',
    TVF: 'Transavia France',
    TSC: 'Air Transat',
    TUI: 'TUIfly',
    UAE: 'Emirates',
    UAL: 'United Airlines',
    UPS: 'UPS Airlines',
    VIR: 'Virgin Atlantic',
    VLG: 'Vueling',
    VOI: 'Volaris',
    VOZ: 'Virgin Australia',
    WJA: 'WestJet',
    WZZ: 'Wizz Air',
    WMT: 'Wizz Air Malta',
    WUK: 'Wizz Air UK',
};

function getAirlineByCallsign(callsign) {
    if (!callsign || typeof callsign !== 'string') return null;
    const cleaned = callsign.trim().toUpperCase();
    if (cleaned.length < 4) return null;
    // Standard airline callsigns start with 3 letters followed by digits/alphanumerics
    const match = cleaned.match(/^([A-Z]{3})\d/);
    if (!match) return null;
    return AIRLINES[match[1]] || null;
}

module.exports = {
    getCountryByIcao24,
    getCountryByRegistration,
    resolveOriginCountry,
    adsbCategoryToOpenSky,
    getAircraftModelName,
    getAirlineByCallsign,
};

