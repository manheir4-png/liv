const { addonBuilder, serveHTTP } = require('./src/index.js')
const fs = require('fs')
const path = require('path')

const API_BASE = 'https://api.cdnlivetv.tv/api/v1'
const USER = 'cdnlivetv'
const PLAN = 'free'
const API_KEY = 'cdn-live-tv'
const LOGOS_CACHE_FILE = path.join(__dirname, 'logos_cache.json')

// Simple in-memory cache with TTL
const cache = new Map()
const CACHE_TTL = 5 * 60 * 1000 // 5 minutes

function getCached(key) {
	const entry = cache.get(key)
	if (entry && Date.now() - entry.ts < CACHE_TTL)
		return entry.data
	cache.delete(key)
	return null
}

function setCache(key, data) {
	cache.set(key, { data, ts: Date.now() })
}

async function fetchJSON(url) {
	const res = await fetch(url)
	return res.json()
}

// ----- Logo lookup via iptv-org API -----
let logoLookup = null
let logoLookupLoading = false
let logoLookupPromise = null

// Start loading logos in the background (fire-and-forget)
function startLogoPreload() {
	if (logoLookupPromise) return
	logoLookupLoading = true
	logoLookupPromise = loadLogoLookup().catch(e => {
		console.error('[Logos] Preload failed:', e.message)
		logoLookup = {}
		logoLookupLoaded = true
		logoLookupLoading = false
	})
}

// Load logos from disk cache or fetch fresh
async function loadLogoLookup() {
	if (logoLookup && logoLookupLoaded) return logoLookup
	if (logoLookupLoading && logoLookupPromise) return logoLookupPromise

	// Try disk cache first
	try {
		if (fs.existsSync(LOGOS_CACHE_FILE)) {
			const stat = fs.statSync(LOGOS_CACHE_FILE)
			// Refresh if older than 7 days
			if (Date.now() - stat.mtimeMs < 7 * 24 * 60 * 60 * 1000) {
				logoLookup = JSON.parse(fs.readFileSync(LOGOS_CACHE_FILE, 'utf8'))
				logoLookupLoaded = true
				console.log('[Logos] Loaded', Object.keys(logoLookup).length, 'logos from disk cache')
				return logoLookup
			}
		}
	} catch (e) { /* ignore */ }

	// Fetch from iptv-org API
	try {
		console.log('[Logos] Fetching from iptv-org API...')
		const logos = await fetchJSON('https://iptv-org.github.io/api/logos.json')
		const lookup = {}

		for (const logo of logos) {
			if (!logo.channel || !logo.url) continue
			// Skip unwanted tags - prefer clean/color logos
			const tags = (logo.tags || []).join(',')
			const isDarkBg = tags.includes('dark') || tags.includes('black') || tags.includes('gray')
			const isWhite = tags.includes('white')
			const isMono = tags.includes('mono') || tags.includes('monochrome')

			const key = logo.channel.toLowerCase()
			// Always take first one, or replace if current is white/dark and new one is not
			if (!lookup[key] || ((isWhite || isDarkBg || isMono) && !(isWhite || isDarkBg || isMono))) {
				lookup[key] = logo.url
			}
		}

		// Save to disk
		fs.writeFileSync(LOGOS_CACHE_FILE, JSON.stringify(lookup))
		logoLookup = lookup
		logoLookupLoaded = true
		console.log('[Logos] Fetched and cached', Object.keys(lookup).length, 'logos')
		return lookup
	} catch (e) {
		console.error('[Logos] Fetch failed:', e.message)
		logoLookupLoaded = true
		logoLookup = {}
		return {}
	}
}

// Get the logo lookup if ready (non-blocking)
// Returns lookup if loaded, null if still loading
function getLogoLookupIfReady() {
	if (logoLookup && logoLookupLoaded) return logoLookup
	// Kick off load if not started yet
	if (!logoLookupLoading) startLogoPreload()
	return null
}

// Synchronous version for when we just need whatever's available
function getLogoSync() {
	return (logoLookupLoaded && logoLookup) ? logoLookup : null
}
// Normalize a channel name for logo matching
function normalizeForLogo(name) {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, '')      // strip special chars
		.replace(/\s+/g, '')               // strip spaces
		.replace(/^hd$/i, '')              // strip standalone "HD"
		.trim()
}

// Try to find a logo for a channel by name/code
// Returns logo URL or null
function findLogo(channelName, code, lookup) {
	if (!lookup || !channelName) return null

	// Try various name formats against logo keys
	// Logo keys look like: "BBCOne.gb", "CNN.us", "SportTV1.pt"
	const nameClean = normalizeForLogo(channelName)
	const altNameClean = channelName.toLowerCase().replace(/[^a-z0-9]/g, '')

	// Build candidate suffixes from country code
	const suffixes = code ? ['.' + code.toLowerCase()] : []
	// Also try without country suffix
	suffixes.push('')

	for (const suffix of suffixes) {
		// Exact match with suffix
		for (const key of Object.keys(lookup)) {
			const baseKey = key.toLowerCase()
			// Try: nameClean.code matches key
			if (baseKey === nameClean + suffix) return lookup[key]
			// Try: key base (without .xx suffix) matches our name
			const keyBase = baseKey.replace(/\.[a-z]{2,3}$/, '')
			if (keyBase === nameClean || keyBase === altNameClean) return lookup[key]
		}
	}

	// Fuzzy: channel name contains or is contained in logo key
	const searchName = altNameClean || nameClean
	for (const key of Object.keys(lookup)) {
		const keyBase = key.toLowerCase().replace(/\.[a-z]{2,3}$/, '')
		if (keyBase.length < 4) continue // skip very short keys
		if (searchName.includes(keyBase) || keyBase.includes(searchName)) {
			return lookup[key]
		}
	}

	return null
}

// Extract m3u8 URL from the player page HTML
// Cache extracted stream URLs for 2 hours (tokens are long-lived)
const streamUrlCache = new Map()
const STREAM_URL_TTL = 2 * 60 * 60 * 1000 // 2 hours

function getCachedStreamUrl(key) {
	const entry = streamUrlCache.get(key)
	if (entry && Date.now() - entry.ts < STREAM_URL_TTL)
		return entry.data
	streamUrlCache.delete(key)
	return null
}

function setCachedStreamUrl(key, url) {
	streamUrlCache.set(key, { data: url, ts: Date.now() })
}

// Decode the custom base64 used by the player page
function decodeB64(s) {
	s = s.replace(/-/g, '+').replace(/_/g, '/')
	while (s.length % 4) s += '='
	try {
		return decodeURIComponent(escape(Buffer.from(s, 'base64').toString('binary')))
	} catch (e) {
		return Buffer.from(s, 'base64').toString('utf8')
	}
}

async function extractM3u8Url(playerUrl) {
	const cached = getCachedStreamUrl(playerUrl)
	if (cached) return cached

	try {
		const res = await fetch(playerUrl)
		const html = await res.text()

		// Find the base64 decode function name (randomized per request)
		// Pattern: function XXXXX(s){s=s.replace(/-/...
		var funcMatch = html.match(/function (\w+)\(s\)\{s=s\.replace\(\/-/)
		if (!funcMatch) {
			console.log('[M3U8] Could not find decode function')
			return null
		}
		var funcName = funcMatch[1]

		// Extract all base64 variable assignments: var NAME='BASE64'
		var varMap = {}
		var varRe = /\bvar\s+(\w+)\s*=\s*'([A-Za-z0-9+/_=-]+)'/g
		var vm
		while ((vm = varRe.exec(html)) !== null) {
			varMap[vm[1]] = decodeB64(vm[2])
		}

		// Find the final URL assembly using funcName
		// Look for: var SOMENAME = funcName(VAR1) + funcName(VAR2) + ...;
		var assemblyIdx = html.indexOf('var ')
		while (assemblyIdx !== -1) {
			var semiIdx = html.indexOf(';', assemblyIdx)
			if (semiIdx === -1) break
			var line = html.substring(assemblyIdx, semiIdx)
			if (line.includes(funcName + '(')) {
				// Extract variable names from funcName(VARNAME) calls using split
				var chunks = line.split(funcName + '(')
				var parts = []
				for (var ci = 1; ci < chunks.length; ci++) {
					var endParen = chunks[ci].indexOf(')')
					if (endParen !== -1) {
						var varName = chunks[ci].substring(0, endParen)
						if (varMap[varName]) parts.push(varMap[varName])
					}
				}
				if (parts.length > 0) {
					var m3u8Url = parts.join('')
					if (m3u8Url && m3u8Url.includes('.m3u8')) {
						console.log('[M3U8] Extracted:', m3u8Url.substring(0, 80) + '...')
						setCachedStreamUrl(playerUrl, m3u8Url)
						return m3u8Url
					}
				}
				break
			}
			assemblyIdx = html.indexOf('var ', semiIdx)
		}

		console.log('[M3U8] Could not find stream URL in player page')
		return null
	} catch (err) {
		console.error('[M3U8 Error]:', err.message)
		return null
	}
}

// Fetch all channels
async function fetchChannels() {
	const k = 'channels'
	const c = getCached(k)
	if (c) return c
	const data = await fetchJSON(`${API_BASE}/channels/?user=${USER}&plan=${PLAN}`)
	setCache(k, data)
	return data
}

// Fetch all sports
async function fetchSports() {
	const k = 'sports'
	const c = getCached(k)
	if (c) return c
	const data = await fetchJSON(`${API_BASE}/events/sports/?user=${USER}&plan=${PLAN}`)
	setCache(k, data)
	return data
}

// Fetch single sport category
async function fetchSportCategory(category) {
	const k = `sports_${category}`
	const c = getCached(k)
	if (c) return c
	const data = await fetchJSON(`${API_BASE}/events/sports/${category}/?user=${USER}&plan=${PLAN}`)
	setCache(k, data)
	return data
}

// Country code → name + flag emoji mapping
const COUNTRY_MAP = {
	'ae': { name: 'United Arab Emirates', flag: '🇦🇪' },
	'ar': { name: 'Argentina', flag: '🇦🇷' },
	'at': { name: 'Austria', flag: '🇦🇹' },
	'au': { name: 'Australia', flag: '🇦🇺' },
	'be': { name: 'Belgium', flag: '🇧🇪' },
	'bg': { name: 'Bulgaria', flag: '🇧🇬' },
	'br': { name: 'Brazil', flag: '🇧🇷' },
	'ca': { name: 'Canada', flag: '🇨🇦' },
	'cl': { name: 'Chile', flag: '🇨🇱' },
	'cy': { name: 'Cyprus', flag: '🇨🇾' },
	'cz': { name: 'Czech Republic', flag: '🇨🇿' },
	'de': { name: 'Germany', flag: '🇩🇪' },
	'dk': { name: 'Denmark', flag: '🇩🇰' },
	'es': { name: 'Spain', flag: '🇪🇸' },
	'fr': { name: 'France', flag: '🇫🇷' },
	'gb': { name: 'United Kingdom', flag: '🇬🇧' },
	'gr': { name: 'Greece', flag: '🇬🇷' },
	'hr': { name: 'Croatia', flag: '🇭🇷' },
	'il': { name: 'Israel', flag: '🇮🇱' },
	'in': { name: 'India', flag: '🇮🇳' },
	'it': { name: 'Italy', flag: '🇮🇹' },
	'mx': { name: 'Mexico', flag: '🇲🇽' },
	'nl': { name: 'Netherlands', flag: '🇳🇱' },
	'nz': { name: 'New Zealand', flag: '🇳🇿' },
	'pl': { name: 'Poland', flag: '🇵🇱' },
	'pt': { name: 'Portugal', flag: '🇵🇹' },
	'ro': { name: 'Romania', flag: '🇷🇴' },
	'rs': { name: 'Serbia', flag: '🇷🇸' },
	'ru': { name: 'Russia', flag: '🇷🇺' },
	'sa': { name: 'Saudi Arabia', flag: '🇸🇦' },
	'se': { name: 'Sweden', flag: '🇸🇪' },
	'tr': { name: 'Turkey', flag: '🇹🇷' },
	'us': { name: 'United States', flag: '🇺🇸' },
	'uy': { name: 'Uruguay', flag: '🇺🇾' },
	'za': { name: 'South Africa', flag: '🇿🇦' },
}

// Build sorted country list for catalogs
const COUNTRY_CODES = Object.keys(COUNTRY_MAP).sort((a, b) =>
	COUNTRY_MAP[a].name.localeCompare(COUNTRY_MAP[b].name)
)

// Sport catalog definitions: { id, name, emoji, apiCategory }
const SPORTS = [
	{ id: 'soccer', name: 'Soccer', emoji: '⚽', api: 'soccer' },
	{ id: 'nfl', name: 'NFL', emoji: '🏈', api: 'nfl' },
	{ id: 'nba', name: 'NBA', emoji: '🏀', api: 'nba' },
	{ id: 'nhl', name: 'NHL', emoji: '🏒', api: 'nhl' },
	{ id: 'mlb', name: 'MLB', emoji: '⚾', api: 'mlb' },
	{ id: 'ncaa', name: 'NCAA', emoji: '🎓', api: 'ncaa' },
	{ id: 'ncaaw', name: 'NCAAW', emoji: '🎓', api: 'ncaaw' },
	{ id: 'basketball', name: 'Basketball', emoji: '🏀', api: 'basketball' },
	{ id: 'hockey', name: 'Hockey', emoji: '🏒', api: 'hockey' },
	{ id: 'tennis', name: 'Tennis', emoji: '🎾', api: 'tennis' },
	{ id: 'golf', name: 'Golf', emoji: '⛳', api: 'golf' },
	{ id: 'motorsport', name: 'Motorsport', emoji: '🏎️', api: 'motorsport' },
	{ id: 'ufc', name: 'UFC', emoji: '🥊', api: 'ufc' },
	{ id: 'wwe', name: 'WWE', emoji: '🤼', api: 'wwe' },
	{ id: 'mma', name: 'MMA', emoji: '🥋', api: 'mma' },
	{ id: 'cricket', name: 'Cricket', emoji: '🏏', api: 'cricket' },
	{ id: 'cycling', name: 'Cycling', emoji: '🚴', api: 'cycling' },
	{ id: 'volleyball', name: 'Volleyball', emoji: '🏐', api: 'volleyball' },
	{ id: 'badminton', name: 'Badminton', emoji: '🏸', api: 'badminton' },
	{ id: 'handball', name: 'Handball', emoji: '🤾', api: 'handball' },
	{ id: 'darts', name: 'Darts', emoji: '🎯', api: 'darts' },
	{ id: 'futsal', name: 'Futsal', emoji: '⚽', api: 'futsal' },
	{ id: 'horse_racing', name: 'Horse Racing', emoji: '🐎', api: 'horse_racing' },
	{ id: 'winter_sports', name: 'Winter Sports', emoji: '⛷️', api: 'winter_sports' },
	{ id: 'rugby', name: 'Rugby', emoji: '🏉', api: 'rugby' },
]

const builder = new addonBuilder({
	id: 'org.cdnlivetv',
	version: '1.0.0',
	name: 'CDN Live TV',
	description: 'Watch 700+ live TV channels and sports events from 35+ countries. Soccer, NFL, NBA, NHL, MLB, UFC, Tennis, Golf and more.',
	resources: [
		{ name: 'catalog', types: ['tv'], idPrefixes: ['cdnlivetv:'] },
		{ name: 'meta', types: ['tv'], idPrefixes: ['cdnlivetv:'] },
		{ name: 'stream', types: ['tv'], idPrefixes: ['cdnlivetv:'] },
	],
	types: ['tv'],
	idPrefixes: ['cdnlivetv:'],
	catalogs: [
		{ id: 'all_channels', name: '📺 All Channels', type: 'tv', extra: [{ name: 'search', isRequired: false }] },
		...COUNTRY_CODES.map(code => ({
			id: `country_${code}`,
			name: `${COUNTRY_MAP[code].flag} ${COUNTRY_MAP[code].name}`,
			type: 'tv',
			extra: [{ name: 'search', isRequired: false }],
		})),
		...SPORTS.map(s => ({ id: s.id, name: `${s.emoji} ${s.name}`, type: 'tv' })),
	],
	logo: 'https://cdnlivetv.tv/favicon.ico',
})

// Helper: check if a channel name matches a search term
function matchesSearch(name, searchTerm) {
	if (!searchTerm) return true
	const term = searchTerm.toLowerCase()
	return name.toLowerCase().includes(term)
}

// Build a channel meta object with logo if available
// Takes the synchronous lookup so catalog responses are instant
function buildChannelMeta(ch, lookup) {
	const logo = lookup ? findLogo(ch.name, ch.code, lookup) : null
	// Use logo as poster (iptv-org logos work), fall back to landscape thumbnail
	// CDN Live TV image endpoint may require auth/referrer
	const useLogo = !!logo
	return {
		id: `cdnlivetv:channel:${encodeURIComponent(ch.name)}:${ch.code}`,
		type: 'tv',
		name: ch.name,
		poster: useLogo ? logo : ch.image,
		posterShape: useLogo ? 'square' : 'landscape',
		background: useLogo ? logo : ch.image,
		description: `${ch.code.toUpperCase()} — ${ch.status === 'online' ? '🟢 Live' : '🔴 Offline'}` + (ch.viewers > 0 ? ` | ${ch.viewers} viewers` : ''),
	}
}

// Catalog handler
builder.defineCatalogHandler(async function(args) {
	const { id, extra } = args
	const search = (extra || {}).search || ''
	console.log(`[Catalog] Requested: ${id}` + (search ? ` (search: "${search}")` : ''))

	try {
		// ---- ALL CHANNELS ----
		if (id === 'all_channels') {
			// Start preloading logos in background (returns existing if cached)
			startLogoPreload()
			const lookup = getLogoSync()
			const data = await fetchChannels()
			const channels = (data.channels || [])
				.filter(ch => matchesSearch(ch.name, search))

			// Show search results from sports too
			if (search) {
				const allSports = await fetchSports()
				const sportsData = allSports[API_KEY] || {}
				const sportsMetas = []
				for (const key of Object.keys(sportsData)) {
					if (Array.isArray(sportsData[key])) {
						for (const event of sportsData[key]) {
							if (matchesSearch(event.homeTeam + ' ' + event.awayTeam + ' ' + event.tournament, search)) {
								sportsMetas.push({
									id: `cdnlivetv:sports:${event.gameID}`,
									type: 'tv',
									name: `${event.homeTeam} vs ${event.awayTeam}`,
									poster: event.homeTeamIMG,
									posterShape: 'landscape',
									background: event.countryIMG,
									description: `${event.tournament} | ${event.country}${event.status ? ` | ${event.status}` : ''}`,
									releaseInfo: event.time,
								})
							}
						}
					}
				}

				const metas = channels.map(ch => buildChannelMeta(ch, lookup))
				console.log(`[Catalog] Search results: ${metas.length} channels + ${sportsMetas.length} sports`)
				return { metas: [...sportsMetas, ...metas] }
			}

			const metas = channels.map(ch => buildChannelMeta(ch, lookup))
			console.log(`[Catalog] All Channels: ${metas.length} channels`)
			return { metas }
		}

		// ---- COUNTRY FILTERS ----
		if (id.startsWith('country_')) {
			const code = id.replace('country_', '')
			startLogoPreload()
			const lookup = getLogoSync()
			const data = await fetchChannels()
			const channels = (data.channels || [])
				.filter(ch => ch.code === code && matchesSearch(ch.name, search))

			const metas = channels.map(ch => buildChannelMeta(ch, lookup))
			console.log(`[Catalog] Country ${code}: ${metas.length} channels`)
			return { metas }
		}

		// ---- SPORTS CATALOGS ----
		const sport = SPORTS.find(s => s.id === id)
		if (sport) {
			const data = await fetchSportCategory(sport.api)
			const sportsData = data[API_KEY] || {}

			// The category name in the response should match, find it
			let events = sportsData[sport.api.toUpperCase()] || []

			// Some APIs use capitalized first letter
			if (!events.length) {
				const capKey = sport.api.charAt(0).toUpperCase() + sport.api.slice(1)
				events = sportsData[capKey] || []
			}

			const metas = events.map(event => ({
				id: `cdnlivetv:sports:${event.gameID}`,
				type: 'tv',
				name: `${event.homeTeam} vs ${event.awayTeam}`,
				poster: event.homeTeamIMG,
				posterShape: 'landscape',
				background: event.countryIMG,
				description: `${event.tournament} | ${event.country}${event.status ? ` | ${event.status}` : ''}`,
				releaseInfo: event.time,
			}))

			console.log(`[Catalog] ${id}: ${metas.length} events`)
			return { metas }
		}

		return { metas: [] }
	} catch (err) {
		console.error(`[Catalog Error] ${id}:`, err.message)
		return { metas: [] }
	}
})

// Meta handler - provides detail page when clicking a channel/event
builder.defineMetaHandler(async function(args) {
	const { id } = args
	console.log(`[Meta] Requested: ${id}`)

	try {
		// ---- TV CHANNEL META ----
		if (id.startsWith('cdnlivetv:channel:')) {
			const parts = id.replace('cdnlivetv:channel:', '').split(':')
			const name = decodeURIComponent(parts[0])
			const code = parts[1] || name

			const [data, lookup] = await Promise.all([fetchChannels(), loadLogoLookup()])
			const channels = data.channels || []
			const ch = channels.find(c => c.code === code) || {}
			const logo = findLogo(ch.name || name, ch.code || code, lookup)

			return {
				meta: {
					id: id,
					type: 'tv',
					name: ch.name || name,
					poster: logo || ch.image,
					posterShape: logo ? 'square' : 'landscape',
					background: ch.image,
					logo: logo || undefined,
					description: `${(ch.code || code).toUpperCase()} — ${ch.status === 'online' ? '🟢 Live Now' : '🔴 Offline'}` + (ch.viewers > 0 ? ` | ${ch.viewers} viewers` : ''),
					releaseInfo: ch.status === 'online' ? 'Live' : 'Offline',
					language: ch.lang || ch.country,
					country: ch.country,
				},
			}
		}

		// ---- SPORTS EVENT META ----
		if (id.startsWith('cdnlivetv:sports:')) {
			const gameID = id.replace('cdnlivetv:sports:', '')

			const data = await fetchSports()
			const sportsData = data[API_KEY] || {}

			let event = null
			for (const key of Object.keys(sportsData)) {
				if (Array.isArray(sportsData[key])) {
					const found = sportsData[key].find(e => e.gameID === gameID)
					if (found) { event = found; break }
				}
			}

			if (!event) {
				console.log(`[Meta] Event not found: ${gameID}`)
				return { meta: { id, type: 'tv', name: 'Unknown Event' } }
			}

			return {
				meta: {
					id: id,
					type: 'tv',
					name: `${event.homeTeam} vs ${event.awayTeam}`,
					poster: event.homeTeamIMG,
					posterShape: 'landscape',
					background: event.countryIMG || event.homeTeamIMG,
					description: `${event.tournament} | ${event.country}${event.status ? ` | ${event.status}` : ''}`,
					releaseInfo: event.time,
				},
			}
		}

		return { meta: { id, type: 'tv', name: id } }
	} catch (err) {
		console.error(`[Meta Error] ${id}:`, err.message)
		return { meta: { id, type: 'tv', name: 'Error' } }
	}
})

// Stream handler
builder.defineStreamHandler(async function(args) {
	const { id } = args
	console.log(`[Stream] Requested: ${id}`)

	try {
		// ---- TV CHANNEL STREAMS ----
		if (id.startsWith('cdnlivetv:channel:')) {
			const parts = id.replace('cdnlivetv:channel:', '').split(':')
			const name = decodeURIComponent(parts[0])
			const code = parts[1] || name

			const playerUrl = `https://cdnlivetv.tv/api/v1/channels/player/?name=${encodeURIComponent(name)}&code=${code}&user=${USER}&plan=${PLAN}`

			// Extract the actual m3u8 stream URL for in-app playback
			const m3u8Url = await extractM3u8Url(playerUrl)

			return {
				streams: m3u8Url ? [{
					name: `▶ ${name}`,
					description: `Watch ${name} (${code.toUpperCase()}) live`,
					url: m3u8Url,
					behaviorHints: {
						notWebReady: true,
					},
				}] : [{
					name: `▶ Watch ${name}`,
					title: `Watch ${name} (${code.toUpperCase()}) live on CDN Live TV`,
					externalUrl: playerUrl,
				}],
			}
		}

		// ---- SPORTS EVENT STREAMS ----
		if (id.startsWith('cdnlivetv:sports:')) {
			const gameID = id.replace('cdnlivetv:sports:', '')

			const data = await fetchSports()
			const sportsData = data[API_KEY] || {}

			// Search all category arrays for the event
			let event = null
			for (const key of Object.keys(sportsData)) {
				if (Array.isArray(sportsData[key])) {
					const found = sportsData[key].find(e => e.gameID === gameID)
					if (found) {
						event = found
						break
					}
				}
			}

			if (!event) {
				console.log(`[Stream] Event not found: ${gameID}`)
				return { streams: [] }
			}

			// Resolve m3u8 URLs for all channels concurrently
			const streams = await Promise.all((event.channels || []).map(async (ch) => {
				const m3u8Url = await extractM3u8Url(ch.url)
				if (m3u8Url) {
					return {
						name: `▶ ${ch.channel_name}${ch.viewers && ch.viewers !== '0' ? ` (${ch.viewers} viewers)` : ''}`,
						description: `Watch ${event.homeTeam} vs ${event.awayTeam} on ${ch.channel_name}`,
						url: m3u8Url,
						behaviorHints: {
							notWebReady: true,
						},
					}
				}
				return {
					name: `🌐 ${ch.channel_name}${ch.viewers && ch.viewers !== '0' ? ` (${ch.viewers} viewers)` : ''}`,
					description: `Open ${ch.channel_name} in browser`,
					externalUrl: ch.url,
				}
			}))

			console.log(`[Stream] ${event.homeTeam} vs ${event.awayTeam}: ${streams.length} streams`)
			return { streams }
		}

		return { streams: [] }
	} catch (err) {
		console.error(`[Stream Error] ${id}:`, err.message)
		return { streams: [] }
	}
})

const port = process.env.PORT || 7000

// Preload logo lookup in background so first catalog load is fast
startLogoPreload()

serveHTTP(builder.getInterface(), { port })

console.log(`\n🚀 CDN Live TV Addon running at http://127.0.0.1:${port}/manifest.json`)
console.log(`   Install in Stremio: http://127.0.0.1:${port}/manifest.json\n`)
