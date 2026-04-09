const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

function titleOf(a) {
    return a.title?.english || a.title?.romaji || a.title?.native || 'Unknown';
}
function scoreLabel(s) { return s ? (s / 10).toFixed(1) : null; }
function formatStatus(s) {
    return { RELEASING: 'Airing', FINISHED: 'Finished', NOT_YET_RELEASED: 'Upcoming', CANCELLED: 'Cancelled' }[s] || s || '';
}
function stripHtml(html) {
    return html ? html.replace(/<[^>]*>/g, '').replace(/&[a-z]+;/g, ' ').trim() : '';
}

// ── Provider config ──────────────────────────────────────────────
const PROVIDER_NAMES = {
    arc: 'Zenith',
    zoro: 'Nebula',
    kiwi: 'Astra',
    hop: 'Orbit',
    jet: 'Comet',
};
// Priority order (best → fallback)
const PROVIDER_ORDER = ['kiwi', 'arc', 'zoro', 'hop', 'jet'];

const PROXY_BASE = 'https://proxy-chanime.vercel.app/proxy/';

function b64e(s) {
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function proxyM3u8(url, referer) {
    let proxied = PROXY_BASE + b64e(url);
    if (referer) proxied += '?r=' + b64e(referer);
    return proxied;
}

// ── State ────────────────────────────────────────────────────────
const params = new URLSearchParams(window.location.search);
const animeId = params.get('id');
let currentAudio = 'sub';
let animeData = null;
let episodeData = null;
let displayedCount = 20;

// Player state
let hlsInstance = null;
let currentEpId = null;
let currentEpNum = null;

// Server selector state
// streamsByProvider: { providerKey: { hls: [{ url, quality }], embed: [{ url, quality }] } }
let streamsByProvider = {};
let activeServerKey = null; // e.g. 'arc-hls' or 'kiwi-embed'
let activeQuality = null; // e.g. '1080p'

// AniList tracking state — module-level, survives player rebuilds
const _notifiedAnimes = new Set(); // animeIds we’ve already initialized via API this session
let _lastEpToast = null;           // "animeId:epNum" - prevents duplicate toast on same ep

// Current subtitles — set by activateServer, applied in attachPlayerControls after DOM is ready
let _currentSubtitles = [];

// ── Init ─────────────────────────────────────────────────────────
async function loadAnime() {
    if (!animeId) { window.location.href = 'index.html'; return; }

    try {
        const [info, episodes] = await Promise.all([
            Chanime.info(animeId),
            Chanime.episodes(animeId)
        ]);

        animeData = info;
        const providers = episodes.providers || {};
        // Store raw provider data for episode ID mapping across providers
        window._rawProviders = providers;
        const providerList = Object.values(providers);
        episodeData = { sub: [], dub: [] };

        let seasonsList = [];
        for (const p of providerList) {
            const subEps = p.episodes?.sub || [];
            if (subEps.length > episodeData.sub.length) episodeData.sub = subEps;

            const dubEps = p.episodes?.dub || [];
            if (dubEps.length > episodeData.dub.length) episodeData.dub = dubEps;

            if (!seasonsList.length && p.meta?.seasons?.length > 0) {
                seasonsList = p.meta.seasons;
            }
        }

        renderDetails(animeData, seasonsList);
        renderEpisodes();
        loadRecommendations();
        initEpSearch();

        if (!episodeData.dub.length) {
            const dubBtn = document.querySelector('[data-audio="dub"]');
            if (dubBtn) { dubBtn.style.opacity = '0.4'; dubBtn.title = 'No dub episodes available'; }
        }

        document.title = `${titleOf(animeData)} — Chanime`;
    } catch (e) {
        console.error('Failed to load anime info', e);
        $('#main-content').innerHTML = '<div class="container" style="padding:100px 0;text-align:center;"><h2 style="color:var(--accent-red)">Failed to load anime.</h2><p>Please try again later.</p></div>';
    }
}

function showRedirectLoading(title) {
    let overlay = document.querySelector('.redirect-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.className = 'redirect-overlay';
        overlay.innerHTML = `
            <div class="redirect-spinner"></div>
            <div class="redirect-text">Finding ${title}...</div>
        `;
        document.body.appendChild(overlay);
    } else {
        overlay.querySelector('.redirect-text').textContent = `Finding ${title}...`;
        overlay.style.display = 'flex';
    }
}

window.resolveSeason = async function (event, title, slug) {
    if (event) event.preventDefault();
    showRedirectLoading(title);

    try {
        // Try to search for this specific season title
        const results = await Chanime.search(title, 1, 5);
        const list = Array.isArray(results) ? results : (results.results || results.data || []);

        // Try to find a good match in search results
        // Optimization: favor exact title matches or very close ones
        let match = list.find(a => {
            const t = (a.title?.english || a.title?.romaji || a.title || '').toLowerCase();
            return t === title.toLowerCase();
        });

        if (!match && list.length > 0) {
            match = list[0]; // Fallback to first result if no exact match
        }

        if (match && match.id) {
            location.href = `anime.html?id=${match.id}`;
        } else {
            // Final fallback to browse.html?q=
            location.href = `browse.html?q=${encodeURIComponent(title)}`;
        }
    } catch (e) {
        console.error('Resolution failed', e);
        location.href = `browse.html?q=${encodeURIComponent(title)}`;
    }
};

// ── Details ──────────────────────────────────────────────────────
function renderDetails(anime, seasons = []) {
    const title = titleOf(anime);
    const banner = anime.bannerImage || '';
    const poster = anime.coverImage?.large || '';
    const score = scoreLabel(anime.averageScore);
    const year = anime.seasonYear || '';
    const format = anime.format || '';
    const status = formatStatus(anime.status);
    const studio = anime.studios?.nodes?.[0]?.name || '';
    const episodesCount = anime.episodes || '?';
    const duration = anime.duration ? `${anime.duration} min` : '';

    const detailsEl = $('#anime-details');
    if (!detailsEl) return;

    let seasonsHtml = '';
    if (seasons && seasons.length > 0) {
        seasonsHtml = `
            <div style="padding: 24px; border-top: 1px solid rgba(255,255,255,0.05);">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px;">
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h7"/></svg>
                        <h3 style="font-size: 1rem; font-weight: 800; color: var(--text-primary); text-transform: uppercase; letter-spacing: 0.05em; margin: 0;">SEASONS</h3>
                    </div>
                    <div style="display: flex; gap: 8px;">
                        <button onclick="document.getElementById('seasons-scroll-container').scrollBy({left: -200, behavior: 'smooth'})" style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); border-radius: 50%; width: 32px; height: 32px; display: flex; align-items: center; justify-content: center; cursor: pointer; color: white;" onmouseover="this.style.background='rgba(255,255,255,0.1)'" onmouseout="this.style.background='rgba(255,255,255,0.05)'">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M15 18l-6-6 6-6"/></svg>
                        </button>
                        <button onclick="document.getElementById('seasons-scroll-container').scrollBy({left: 200, behavior: 'smooth'})" style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); border-radius: 50%; width: 32px; height: 32px; display: flex; align-items: center; justify-content: center; cursor: pointer; color: white;" onmouseover="this.style.background='rgba(255,255,255,0.1)'" onmouseout="this.style.background='rgba(255,255,255,0.05)'">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M9 18l6-6-6-6"/></svg>
                        </button>
                    </div>
                </div>
                <div id="seasons-scroll-container" style="display: flex; gap: 14px; overflow-x: auto; padding-bottom: 8px; scroll-behavior: smooth;" class="hide-scrollbar">
                    ${seasons.map(s => {
            let searchTitle = s.title || title;
            let sUrl = s.url || '';

            if (sUrl.includes('/watch/')) {
                let slug = sUrl.split('/watch/').pop();
                let parts = slug.split('-');
                if (parts.length > 1 && parts[parts.length - 1].match(/^[a-z0-9]+$/)) {
                    parts.pop();
                }
                searchTitle = parts.join(' ');
            } else if (searchTitle.toLowerCase().match(/^season \d+/)) {
                searchTitle = title + ' ' + searchTitle;
            }

            let link = `browse.html?q=${encodeURIComponent(searchTitle)}`;
            const subtext = s.episodes ? `${s.episodes}` : '';

            return `
                        <a href="${link}" 
                           onclick="resolveSeason(event, '${searchTitle.replace(/'/g, "\\'")}', '${sUrl}')"
                           style="flex: 0 0 auto; width: 170px; text-decoration: none; position: relative; border-radius: var(--radius-md); overflow: hidden; border: 1px solid rgba(255,255,255,0.08); aspect-ratio: 2/3; display: block; group;">
                            <img src="${s.poster || poster || banner}" style="width: 100%; height: 100%; object-fit: cover; filter: brightness(0.65); transition: all 0.3s ease;" onmouseover="this.style.filter='brightness(1)'; this.style.transform='scale(1.05)';" onmouseout="this.style.filter='brightness(0.65)'; this.style.transform='scale(1)';" loading="lazy" onerror="this.src='https://via.placeholder.com/200x300?text=?'">
                            <div style="position: absolute; bottom: 0; left: 0; right: 0; padding: 16px; background: linear-gradient(to top, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0) 100%);">
                                <div style="font-weight: 800; font-size: 1.1rem; color: #fff; line-height: 1.2; text-shadow: 0 2px 4px rgba(0,0,0,0.8);">${s.title}</div>
                                ${subtext ? `<div style="font-size: 0.85rem; color: rgba(255,255,255,0.8); margin-top: 6px; text-shadow: 0 1px 2px rgba(0,0,0,0.8);">${subtext}</div>` : ''}
                            </div>
                        </a>
                        `;
        }).join('')}
                </div>
            </div>
        `;
    }

    detailsEl.innerHTML = `
        <div class="detail-banner">
            ${banner ? `<img src="${banner}" alt="${title}">` : '<div style="width:100%;height:100%;background:linear-gradient(180deg,#111,#080808)"></div>'}
        </div>
        <div class="detail-body">
            <img class="detail-poster" src="${poster}" alt="${title}">
            <div class="detail-main">
                <h1 class="detail-title-large">${title}</h1>
                <div class="detail-genres">
                    ${(anime.genres || []).map(g => `<span class="detail-genre-tag">${g}</span>`).join('')}
                </div>
                <div class="detail-desc">${anime.description || 'No description available.'}</div>
            </div>
        </div>
        <div class="detail-stats-grid">
            <div class="detail-stat-box"><span class="stat-box-label">Rating</span><span class="stat-box-value">${score ? '★ ' + score : 'N/A'}</span></div>
            <div class="detail-stat-box"><span class="stat-box-label">Format</span><span class="stat-box-value">${format}</span></div>
            <div class="detail-stat-box"><span class="stat-box-label">Status</span><span class="stat-box-value">${status}</span></div>
            <div class="detail-stat-box"><span class="stat-box-label">Year</span><span class="stat-box-value">${year}</span></div>
            <div class="detail-stat-box"><span class="stat-box-label">Studio</span><span class="stat-box-value">${studio}</span></div>
            <div class="detail-stat-box"><span class="stat-box-label">Episodes</span><span class="stat-box-value">${episodesCount}</span></div>
            <div class="detail-stat-box"><span class="stat-box-label">Duration</span><span class="stat-box-value">${duration}</span></div>
        </div>
        ${seasonsHtml}
    `;
}


// ── Episodes ─────────────────────────────────────────────────────
function renderEpisodes(query = '') {
    const epList = $('#ep-list');
    if (!epList) return;

    let list = episodeData[currentAudio] || [];

    if (query) {
        const q = query.toLowerCase();
        list = list.filter(ep =>
            ep.number.toString().includes(q) ||
            (ep.title && ep.title.toLowerCase().includes(q))
        );
    }

    const total = list.length;
    const items = query ? list : list.slice(0, displayedCount);

    if (!items.length) {
        const msg = query
            ? 'No episodes match your search.'
            : `No ${currentAudio.toUpperCase()} episodes available for this anime.`;
        epList.innerHTML = `<div style="padding:40px 20px;text-align:center;color:var(--text-muted);font-size:0.9rem;">${msg}</div>`;
        return;
    }

    epList.innerHTML = items.map(ep => `
        <div class="ep-item ${ep.filler ? 'filler-ep' : ''}" data-num="${ep.number}" onclick="switchEpisode('${ep.id}', ${ep.number}, '${(ep.title || '').replace(/'/g, "\\'")}', ${!!ep.filler})">
            <div class="ep-img-wrap">
                <img src="${ep.image || animeData.bannerImage || animeData.coverImage?.large || ''}" alt="Ep ${ep.number}" loading="lazy">
                <div class="ep-num-badge">EP ${ep.number}</div>
            </div>
            <div class="ep-info">
                <div class="ep-item-title">${ep.title || `Episode ${ep.number}`}</div>
                ${ep.airDate ? `<div class="ep-item-air">${ep.airDate}</div>` : ''}
            </div>
        </div>
    `).join('');

    if (!query && displayedCount < total) {
        const loadMoreBtn = document.createElement('button');
        loadMoreBtn.className = 'ep-load-more';
        loadMoreBtn.innerHTML = `<span>Show More</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>`;
        loadMoreBtn.onclick = () => { displayedCount += 20; renderEpisodes(); };
        epList.appendChild(loadMoreBtn);
    }

    // Auto-select first episode on initial load
    if (!query && list.length > 0 && !currentEpId) {
        const first = list[0];
        switchEpisode(first.id, first.number, first.title || `Episode ${first.number}`, true, !!first.filler);
    }
}

function initEpSearch() {
    const input = $('#ep-search-input');
    if (!input) return;
    input.addEventListener('input', (e) => {
        renderEpisodes(e.target.value.trim());
    });
}

// ── Episode Switch & Player ──────────────────────────────────────
window.switchEpisode = async function (id, num, title, initial = false, isFiller = false) {
    // If the 4th argument was passed as a boolean for isFiller instead of initial (from older clicks), handle standard positional args
    if (typeof initial === 'boolean' && arguments.length === 4 && typeof title === 'string') {
        isFiller = initial;
        initial = false;
    }

    $$('.ep-item').forEach(el => {
        el.classList.toggle('active', el.dataset.num == num);
    });

    $('#current-ep-label').innerText = `Episode ${num}`;
    $('#current-ep-title').innerText = title || `Episode ${num}`;

    // Toggle filler warning under the main player title
    const fillerWarnEl = $('#current-ep-filler-warn');
    if (fillerWarnEl) {
        fillerWarnEl.style.display = isFiller ? 'block' : 'none';
    }

    if (!initial) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    currentEpId = id;
    currentEpNum = num;

    // Reset server state
    streamsByProvider = {};
    activeServerKey = null;
    activeQuality = null;

    // Show loading state in player
    setPlayerLoading();

    // Show the server panel (blurred/loading)
    const panel = $('#server-panel');
    if (panel) panel.style.display = 'block';

    // Show loading indicator
    setServerLoading(true);
    hideServerError();

    // Load streams from each provider in priority order
    await loadAllProviderStreams(id, num);
};

// Global timestamp cache for the current episode
let globalTimestamps = { intro: null, outro: null };

async function loadAllProviderStreams(episodeId, epNum) {
    // episodeId is like "watch/kiwi/178005/sub/animepahe-1"
    // We need to figure out which providers have this episode available
    // The episodeId comes from a specific provider's episode list.
    // We try all PROVIDER_ORDER providers to find streams for this episode number.

    // The episode list gave us the ID from one provider. We need to query all
    // providers. But each provider has its own episode IDs. We'll use the raw
    // episodes data to map episode number → provider episode IDs.
    const eps = episodeData[currentAudio] || [];
    const ep = eps.find(e => e.number == epNum);
    if (!ep) {
        setServerLoading(false);
        showServerError('Episode not found.');
        return;
    }

    // The ep.id we have is from one provider. We need all providers' episode IDs.
    // To find the episode ID for a given provider, we look at the raw episode API data.
    // We'll query all providers in parallel using the episode number mapping.
    // Since we already have the episodes data stored globally, build a map.
    const providerEpIds = buildProviderEpIdMap(epNum);

    if (!Object.keys(providerEpIds).length) {
        setServerLoading(false);
        showServerError('No stream sources found for this episode.');
        return;
    }

    // Reset global timestamps before scanning
    globalTimestamps = { intro: null, outro: null };

    // Fetch streams from all providers in parallel
    const results = await Promise.allSettled(
        Object.entries(providerEpIds).map(async ([provKey, epId]) => {
            try {
                const data = await Chanime.watch(provKey, animeId, currentAudio, epId);

                // Aggressively capture intro/outro regardless of which provider is picked
                if (data.intro && data.intro.start !== undefined) {
                    globalTimestamps.intro = { start: data.intro.start, end: data.intro.end };
                }
                if (data.outro && data.outro.start !== undefined) {
                    globalTimestamps.outro = { start: data.outro.start, end: data.outro.end };
                }

                return { provKey, streams: data.streams || [], subtitles: data.subtitles || [] };
            } catch {
                return { provKey, streams: [], subtitles: [] };
            }
        })
    );

    // Build streamsByProvider (with subtitles)
    streamsByProvider = {};
    for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        const { provKey, streams, subtitles } = r.value;
        if (!streams.length) continue;

        const isM3U8 = url => /\.m3u8?(\?|$)/i.test(url);

        // Streams typed as 'embed' but with a .m3u8 URL are actually HLS — promote them
        const hls = streams.filter(s => s.url && (s.type === 'hls' || (s.type === 'embed' && isM3U8(s.url))));

        // Exclude broken Embed sources from zoro (Nebula) and arc (Zenith)
        const embed = streams.filter(s => s.url && s.type === 'embed' && !isM3U8(s.url) && provKey !== 'zoro' && provKey !== 'arc');

        if (hls.length || embed.length) {
            streamsByProvider[provKey] = { hls, embed, subtitles: subtitles || [] };
        }
    }

    setServerLoading(false);

    if (!Object.keys(streamsByProvider).length) {
        showServerError('No playable streams found. Try another episode or come back later.');
        setPlayerError();
        return;
    }

    renderServerButtons();

    // Auto-pick the best available server: prefer internal (HLS) first, then external
    let picked = null;
    for (const provKey of PROVIDER_ORDER) {
        if (streamsByProvider[provKey]?.hls?.length) {
            picked = `${provKey}-hls`;
            break;
        }
    }
    if (!picked) {
        for (const provKey of PROVIDER_ORDER) {
            if (streamsByProvider[provKey]?.embed?.length) {
                picked = `${provKey}-embed`;
                break;
            }
        }
    }

    if (picked) activateServer(picked);
}

// Returns ordered list of all available server keys: Internal HLS first, then External embed
function getOrderedServerList() {
    const list = [];
    // Internal (HLS) first, in provider priority order
    for (const pk of PROVIDER_ORDER) {
        if (streamsByProvider[pk]?.hls?.length) list.push(`${pk}-hls`);
    }
    // External (embed) after
    for (const pk of PROVIDER_ORDER) {
        if (streamsByProvider[pk]?.embed?.length) list.push(`${pk}-embed`);
    }
    return list;
}

// Falls back to the next server after current one with a countdown overlay
let _fallbackTimer = null;
function tryNextServer(failedKey) {
    // Clear any existing fallback timer
    if (_fallbackTimer) { clearTimeout(_fallbackTimer); _fallbackTimer = null; }

    const ordered = getOrderedServerList();
    const currentIdx = ordered.indexOf(failedKey);
    const nextKey = ordered[currentIdx + 1];

    if (!nextKey) {
        setPlayerError();
        return;
    }

    // *** Update activeServerKey immediately so re-entrant HLS errors advance the list ***
    activeServerKey = nextKey;

    const nextName = (() => {
        const [pk, type] = nextKey.split('-');
        return `${PROVIDER_NAMES[pk] || pk} (${type.toUpperCase()})`;
    })();

    const playerArea = $('#player-area');
    if (!playerArea) { activateServer(nextKey); return; }

    // Show countdown overlay
    let secs = 3;
    const showCountdown = () => {
        playerArea.innerHTML = `
            <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;
                         width:100%;height:100%;background:#0d0d0d;gap:14px;">
                <div class="player-spinner"></div>
                <span style="color:#94a3b8;font-size:0.88rem;">
                    Server failed. Trying <strong style="color:#c4b5fd;">${nextName}</strong> in <span id="fallback-count">${secs}</span>s…
                </span>
                <button onclick="clearTimeout(window._fbTimer);activateServer('${nextKey}');"
                    style="background:rgba(124,58,237,0.15);border:1px solid rgba(124,58,237,0.4);color:#c4b5fd;
                           padding:5px 18px;border-radius:999px;font-size:0.8rem;cursor:pointer;font-family:inherit;">
                    Switch now
                </button>
            </div>`;
    };
    showCountdown();

    const tick = () => {
        secs--;
        const el = document.getElementById('fallback-count');
        if (el) el.textContent = secs;
        if (secs <= 0) {
            activateServer(nextKey);
        } else {
            window._fbTimer = setTimeout(tick, 1000);
        }
    };
    window._fbTimer = setTimeout(tick, 1000);
}

function buildProviderEpIdMap(epNum) {
    // window._rawProviders is set during loadAnime from /episodes API
    // Each provider has its own episode list with its own IDs.
    // ep.id format: "watch/kiwi/178005/sub/animepahe-1"
    // The watch API wants just the raw episode ID (last segment).
    const map = {};
    const rawProviders = window._rawProviders || {};
    for (const provKey of PROVIDER_ORDER) {
        const pData = rawProviders[provKey];
        if (!pData) continue;
        const eps = pData.episodes?.[currentAudio] || [];
        const ep = eps.find(e => e.number == epNum);
        if (ep && ep.id) {
            // Extract last path segment: "animepahe-1", "zoro-1", etc.
            const rawId = ep.id.split('/').pop();
            map[provKey] = rawId;
        }
    }
    return map;
}

function renderServerButtons() {
    const internalRow = $('#internal-servers');
    const externalRow = $('#external-servers');
    const groupInternal = $('#server-group-internal');
    const groupExternal = $('#server-group-external');

    if (!internalRow || !externalRow) return;
    internalRow.innerHTML = '';
    externalRow.innerHTML = '';

    let hasInternal = false;
    let hasExternal = false;

    for (const provKey of PROVIDER_ORDER) {
        const pStreams = streamsByProvider[provKey];
        if (!pStreams) continue;
        const displayName = PROVIDER_NAMES[provKey] || provKey;

        if (pStreams.hls?.length) {
            hasInternal = true;
            const btn = document.createElement('button');
            btn.className = 'server-btn';
            btn.dataset.server = `${provKey}-hls`;
            btn.innerHTML = `${displayName}<span class="server-btn-tag">HLS</span>`;
            btn.onclick = () => activateServer(`${provKey}-hls`);
            internalRow.appendChild(btn);
        }
        if (pStreams.embed?.length) {
            hasExternal = true;
            const btn = document.createElement('button');
            btn.className = 'server-btn';
            btn.dataset.server = `${provKey}-embed`;
            btn.innerHTML = `${displayName}<span class="server-btn-tag server-btn-tag--embed">Embed</span>`;
            btn.onclick = () => activateServer(`${provKey}-embed`);
            externalRow.appendChild(btn);
        }
    }

    if (groupInternal) groupInternal.style.display = hasInternal ? '' : 'none';
    if (groupExternal) groupExternal.style.display = hasExternal ? '' : 'none';
}

function activateServer(serverKey) {
    activeServerKey = serverKey;

    // Highlight active button
    $$('.server-btn').forEach(b => b.classList.toggle('active', b.dataset.server === serverKey));

    const [provKey, type] = serverKey.split('-'); // e.g. 'kiwi', 'hls'
    const pStreams = streamsByProvider[provKey];
    if (!pStreams) return;

    const streams = type === 'hls' ? pStreams.hls : pStreams.embed;
    if (!streams?.length) return;

    // Store subtitles — applied after player DOM is built (see attachPlayerControls)
    _currentSubtitles = pStreams.subtitles || [];

    // Hide external quality wrap — quality now lives inside the player
    const qualityWrap = $('#quality-wrap');
    if (qualityWrap) qualityWrap.style.display = 'none';

    playCurrentServer();
}

// Applies subtitle tracks to the active video element and updates the captions settings panel
function applySubtitles(subtitles) {
    const vid = $('#player-area video');
    if (!vid) return;

    // Remove old tracks
    [...vid.querySelectorAll('track')].forEach(t => t.remove());

    // Inject new tracks
    subtitles.forEach((sub, i) => {
        const t = document.createElement('track');
        t.kind = 'subtitles';
        t.label = sub.label || sub.language || `Track ${i + 1}`;
        t.srclang = sub.language || 'und';
        t.src = sub.file || sub.url || '';
        vid.appendChild(t);
    });

    // Update captions settings panel
    const captBtn = document.getElementById('kv-sett-captions-btn');
    const captOptsEl = document.getElementById('kv-captions-opts');
    const curCaptLabel = document.getElementById('kv-sett-cur-captions');
    if (!captBtn || !captOptsEl) return;

    if (!subtitles.length) { captBtn.style.display = 'none'; return; }
    captBtn.style.display = '';

    // Pick default: prefer explicit, then English, then first
    const defaultIdx = (() => {
        let i = subtitles.findIndex(s => s.default);
        if (i >= 0) return i;
        i = subtitles.findIndex(s => s.language === 'en' || (s.label || '').toLowerCase().includes('english'));
        return i >= 0 ? i : 0;
    })();
    const activeSub = subtitles[defaultIdx];

    // Build options with kv-opt style (matches quality/speed CSS)
    captOptsEl.innerHTML = [
        `<button class="kv-opt" data-idx="-1">Off</button>`,
        ...subtitles.map((sub, i) => {
            const label = sub.label || sub.language || `Track ${i + 1}`;
            return `<button class="kv-opt${i === defaultIdx ? ' active' : ''}" data-idx="${i}">${label}</button>`;
        })
    ].join('');

    // Auto-enable default track
    setTimeout(() => {
        [...vid.textTracks].forEach((t, i) => {
            t.mode = (i === defaultIdx) ? 'showing' : 'disabled';
        });
        if (curCaptLabel) curCaptLabel.textContent = activeSub.label || activeSub.language || 'On';
    }, 300);

    // Wire up caption selection clicks
    captOptsEl.querySelectorAll('.kv-opt').forEach(btn => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.idx);
            const v = $('#player-area video');
            captOptsEl.querySelectorAll('.kv-opt').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');

            if (v) {
                [...v.textTracks].forEach((t, i) => {
                    t.mode = (i === idx) ? 'showing' : 'disabled';
                });
            }

            if (curCaptLabel) {
                curCaptLabel.textContent = idx === -1 ? 'Off' : btn.textContent;
            }

            const cm = document.getElementById('kv-sett-captions');
            const mm = document.getElementById('kv-sett-main');
            if (cm) cm.style.display = 'none';
            if (mm) mm.style.display = '';
        });
    });
}

function playCurrentServer() {
    if (!activeServerKey) return;
    const [provKey, type] = activeServerKey.split('-');
    const pStreams = streamsByProvider[provKey];
    if (!pStreams) return;

    const streams = type === 'hls' ? pStreams.hls : pStreams.embed;
    if (!streams?.length) return;

    if (type === 'hls') {
        const stream = activeQuality
            ? (streams.find(s => s.quality === activeQuality) || streams[0])
            : streams[0];
        playHLS(stream.url, streams);   // pass full streams so player can build quality menu
    } else {
        const stream = streams[0];
        playEmbed(stream.url);
    }
}

// ── Custom Player ────────────────────────────────────────────────
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
let playerCtrlTimer = null;

function fmt(s) {
    s = Math.floor(s || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
        : `${m}:${String(sec).padStart(2, '0')}`;
}

function buildCustomPlayer(playerArea, video) {
    // Wrap video in custom player shell
    playerArea.innerHTML = '';
    const shell = document.createElement('div');
    shell.className = 'kv-player';
    shell.appendChild(video);

    // Use insertAdjacentHTML so the video element reference is preserved
    shell.insertAdjacentHTML('beforeend', `
    <div class="kv-overlay" id="kv-overlay"></div>
    <div class="kv-buffering" id="kv-buffering" style="display:none;">
        <div class="kv-spinner"></div>
    </div>
    <div class="kv-pause-indicator" id="kv-pause-icon">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5h2v14H8zm6 0h2v14h-2z"/></svg>
    </div>
    <button class="kv-skip-btn" id="kv-skip-btn" style="display:none">Skip</button>
    <div class="kv-controls" id="kv-controls">
        <div class="kv-progress-wrap" id="kv-progress-wrap">
            <div class="kv-buffer" id="kv-buffer"></div>
            <div class="kv-played" id="kv-played"></div>
            <input class="kv-seek" id="kv-seek" type="range" min="0" max="100" step="0.01" value="0">
            <div class="kv-tooltip" id="kv-tooltip">0:00</div>
        </div>
        <div class="kv-bar">
            <div class="kv-bar-left">
                <button class="kv-btn kv-skip-10" id="kv-back-10" title="Backward 10s">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/><path d="M12.39 15.54L10.91 16l-2.03-5.45 1.48-.46 1.15 3.08 1.48-.46 1.15 3.08-1.75.55z" style="display:none"/></svg>
                    <span class="kv-skip-label">10</span>
                </button>
                <button class="kv-btn" id="kv-play" title="Play/Pause">
                    <svg class="icon-play" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5l11 7-11 7z"/></svg>
                    <svg class="icon-pause" viewBox="0 0 24 24" fill="currentColor" style="display:none"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>
                </button>
                <button class="kv-btn kv-skip-10" id="kv-fwd-10" title="Forward 10s">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z"/><path d="M10.74 15.54l1.48-.46 1.15 3.08-1.48.46-1.15-3.08z" style="display:none"/></svg>
                    <span class="kv-skip-label">10</span>
                </button>
                <button class="kv-btn" id="kv-mute" title="Mute">
                    <svg class="icon-vol" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
                    <svg class="icon-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="display:none"><path d="M11 5L6 9H2v6h4l5 4V5z"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>
                </button>
                <input class="kv-vol" id="kv-vol" type="range" min="0" max="1" step="0.01" value="1">
                <span class="kv-time" id="kv-time">0:00 / 0:00</span>
            </div>
            <div class="kv-bar-right">
                <button class="kv-btn" id="kv-portrait" title="Portrait Mode">
                    <svg viewBox="0 0 200 200" style="width:20px;height:20px;transform:none;"><path d="M40 70 A70 70 0 0 1 120 30" fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round"/><polygon points="120,30 110,32 118,40" fill="currentColor"/><path d="M160 130 A70 70 0 0 1 80 170" fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round"/><polygon points="80,170 90,168 82,160" fill="currentColor"/><g transform="rotate(-35 100 100)"><rect x="70" y="60" width="60" height="80" rx="6" fill="currentColor" opacity="0.6"/><path d="M70 120 Q100 90 130 110 L130 140 L70 140 Z" fill="currentColor"/></g></svg>
                </button>
                <button class="kv-btn" id="kv-settings-btn" title="Settings">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
                </button>
                <button class="kv-btn" id="kv-fs" title="Fullscreen">
                    <svg class="icon-fs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
                    <svg class="icon-exit-fs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="display:none"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>
                </button>
            </div>
        </div>
    </div>
    <div class="kv-settings" id="kv-settings" style="display:none">
        <div id="kv-sett-main">
            <div class="kv-sett-item" id="kv-sett-quality-btn">
                <div class="kv-sett-item-left">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg>
                    <span>Quality</span>
                </div>
                <div class="kv-sett-item-right">
                    <span id="kv-sett-cur-qual">Auto</span>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 18l6-6-6-6"/></svg>
                </div>
            </div>
            <div class="kv-sett-item" id="kv-sett-speed-btn">
                <div class="kv-sett-item-left">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>
                    <span>Speed</span>
                </div>
                <div class="kv-sett-item-right">
                    <span id="kv-sett-cur-speed">1x</span>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 18l6-6-6-6"/></svg>
                </div>
            </div>
            <div class="kv-sett-item" id="kv-sett-captions-btn" style="display:none">
                <div class="kv-sett-item-left">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 12h4M7 16h8M13 12h4"/></svg>
                    <span>Captions</span>
                </div>
                <div class="kv-sett-item-right">
                    <span id="kv-sett-cur-captions">Off</span>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 18l6-6-6-6"/></svg>
                </div>
            </div>
        </div>
        
        <div id="kv-sett-quality" style="display:none">
            <div class="kv-sett-back" id="kv-sett-qual-back">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6"/></svg>
                <span>Quality</span>
            </div>
            <div class="kv-settings-options" id="kv-quality-opts"></div>
        </div>

        <div id="kv-sett-speed" style="display:none">
            <div class="kv-sett-back" id="kv-sett-speed-back">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6"/></svg>
                <span>Speed</span>
            </div>
            <div class="kv-settings-options" id="kv-speed-opts"></div>
        </div>

        <div id="kv-sett-captions" style="display:none">
            <div class="kv-sett-back" id="kv-sett-captions-back">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6"/></svg>
                <span>Captions</span>
            </div>
            <div class="kv-settings-options" id="kv-captions-opts"></div>
        </div>
    </div>`);


    playerArea.appendChild(shell);

    // Re-grab video (it was lost after innerHTML overwrite, so find it)
    const vid = shell.querySelector('video') || video;
    attachPlayerControls(shell, vid);
}

function attachPlayerControls(shell, vid) {
    const get = id => shell.querySelector('#' + id) || document.getElementById(id);

    // Apply any pending subtitles now that the player DOM is ready
    applySubtitles(_currentSubtitles);

    const playBtn = get('kv-play');
    const muteBtn = get('kv-mute');
    const volSlider = get('kv-vol');
    const seekSlider = get('kv-seek');
    const timeEl = get('kv-time');
    const bufBar = get('kv-buffer');
    const playBar = get('kv-played');
    const tooltip = get('kv-tooltip');
    const settBtn = get('kv-settings-btn');
    const settPanel = get('kv-settings');
    const settMain = get('kv-sett-main');
    const settQual = get('kv-sett-quality');
    const settSpeed = get('kv-sett-speed');
    const settCaptions = get('kv-sett-captions');
    const qualBtn = get('kv-sett-quality-btn');
    const speedBtn = get('kv-sett-speed-btn');
    const captionsBtn = get('kv-sett-captions-btn');
    const qualBack = get('kv-sett-qual-back');
    const speedBack = get('kv-sett-speed-back');
    const captionsBack = get('kv-sett-captions-back');
    const curQualLabel = get('kv-sett-cur-qual');
    const curSpeedLabel = get('kv-sett-cur-speed');

    const qualOpts = get('kv-quality-opts');
    const speedOpts = get('kv-speed-opts');
    const fsBtn = get('kv-fs');
    const controls = get('kv-controls');
    const pauseIcon = get('kv-pause-icon');
    const skipBtn = get('kv-skip-btn');
    const progressWrap = get('kv-progress-wrap');

    // Nested Settings Navigation
    function showSettPage(page) {
        settMain.style.display = page === 'main' ? 'block' : 'none';
        settQual.style.display = page === 'quality' ? 'block' : 'none';
        settSpeed.style.display = page === 'speed' ? 'block' : 'none';
        if (settCaptions) settCaptions.style.display = page === 'captions' ? 'block' : 'none';
    }

    settBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const isHidden = settPanel.style.display === 'none';
        if (isHidden) {
            showSettPage('main');
            settPanel.style.display = 'block';
        } else {
            settPanel.style.display = 'none';
        }
        if (typeof showControls === 'function') showControls();
    });

    qualBtn?.addEventListener('click', () => showSettPage('quality'));
    speedBtn?.addEventListener('click', () => showSettPage('speed'));
    captionsBtn?.addEventListener('click', () => showSettPage('captions'));
    qualBack?.addEventListener('click', () => showSettPage('main'));
    speedBack?.addEventListener('click', () => showSettPage('main'));
    captionsBack?.addEventListener('click', () => showSettPage('main'));

    document.addEventListener('click', (e) => {
        if (settPanel && !settPanel.contains(e.target) && !settBtn.contains(e.target)) {
            settPanel.style.display = 'none';
        }
    }, true);

    settPanel?.addEventListener('click', e => e.stopPropagation());

    // ── 10s Forward/Backward ──────────────────────
    const back10 = get('kv-back-10');
    const fwd10 = get('kv-fwd-10');

    back10?.addEventListener('click', (e) => {
        e.stopPropagation();
        vid.currentTime = Math.max(0, vid.currentTime - 10);
        if (typeof showControls === 'function') showControls();
    });

    fwd10?.addEventListener('click', (e) => {
        e.stopPropagation();
        vid.currentTime = Math.min(vid.duration, vid.currentTime + 10);
        if (typeof showControls === 'function') showControls();
    });

    // ── Intro/Outro Skip Logic ────────────────────
    let currentSkipTarget = null;
    vid.addEventListener('timeupdate', () => {
        if (!skipBtn) return;
        const cur = vid.currentTime;
        let foundSkip = false;

        // Check if within Intro bounds
        if (globalTimestamps.intro && cur >= globalTimestamps.intro.start && cur <= globalTimestamps.intro.end) {
            skipBtn.textContent = 'Skip Intro';
            skipBtn.style.display = 'block';
            currentSkipTarget = globalTimestamps.intro.end;
            foundSkip = true;
        }
        // Check if within Outro bounds
        else if (globalTimestamps.outro && cur >= globalTimestamps.outro.start && cur <= globalTimestamps.outro.end) {
            skipBtn.textContent = 'Skip Outro';
            skipBtn.style.display = 'block';
            currentSkipTarget = globalTimestamps.outro.end;
            foundSkip = true;
        }

        if (!foundSkip) {
            skipBtn.style.display = 'none';
            currentSkipTarget = null;
        }
    });

    skipBtn?.addEventListener('click', (e) => {
        e.stopPropagation(); // Avoid triggering overlay play/pause
        if (currentSkipTarget !== null) {
            vid.currentTime = currentSkipTarget;
            skipBtn.style.display = 'none';
        }
    });

    // ── Portrait Mode ─────────────────────────────
    const portraitBtn = get('kv-portrait');
    portraitBtn?.addEventListener('click', async (e) => {
        e.stopPropagation();

        const isPortrait = shell.classList.contains('kv-portrait');

        if (!isPortrait) {
            // Enter portrait AND fullscreen
            if (!document.fullscreenElement) {
                const req = shell.requestFullscreen || shell.webkitRequestFullscreen;
                if (req) {
                    try { await req.call(shell); } catch (err) { }
                }
            }
            shell.classList.add('kv-portrait');
            try { await screen.orientation?.lock('landscape'); } catch (err) { }
        } else {
            // Exit portrait and fullscreen
            shell.classList.remove('kv-portrait');
            if (document.fullscreenElement) {
                const exit = document.exitFullscreen || document.webkitExitFullscreen;
                if (exit) {
                    try { await exit.call(document); } catch (err) { }
                }
            }
            try { screen.orientation?.unlock(); } catch (err) { }
        }
    });

    // ── Play / Pause ──────────────────────────────
    function syncPlay() {
        playBtn.querySelector('.icon-play').style.display = vid.paused ? '' : 'none';
        playBtn.querySelector('.icon-pause').style.display = vid.paused ? 'none' : '';
    }
    playBtn?.addEventListener('click', () => vid.paused ? vid.play() : vid.pause());
    vid.addEventListener('play', syncPlay);
    vid.addEventListener('pause', () => { syncPlay(); flashPause(pauseIcon); });

    // Buffering spinner logic
    const bufferingEl = get('kv-buffering');
    vid.addEventListener('waiting', () => { if (bufferingEl) bufferingEl.style.display = 'flex'; });
    vid.addEventListener('playing', () => { if (bufferingEl) bufferingEl.style.display = 'none'; });
    vid.addEventListener('canplay', () => { if (bufferingEl) bufferingEl.style.display = 'none'; });

    function flashPause(el) {
        if (!el) return;
        el.classList.remove('kv-flash');
        void el.offsetWidth;
        el.classList.add('kv-flash');
    }

    // Click on overlay to play/pause (on mobile, toggles controls instead)
    shell.querySelector('#kv-overlay')?.addEventListener('click', (e) => {
        const isMobile = window.innerWidth <= 1024 || ('ontouchstart' in window) || (navigator.maxTouchPoints > 0) || window.matchMedia("(any-pointer: coarse)").matches;

        if (isMobile) {
            const isHidden = controls?.classList.contains('kv-hidden');
            if (isHidden) {
                showControls();
            } else {
                controls?.classList.add('kv-hidden');
                shell.style.cursor = 'none';
                if (settPanel) settPanel.style.display = 'none';
            }
        } else {
            vid.paused ? vid.play() : vid.pause();
        }
    });

    // ── Volume ────────────────────────────────────
    volSlider?.addEventListener('input', () => {
        vid.volume = volSlider.value;
        vid.muted = volSlider.value == 0;
        syncMute();
    });
    muteBtn?.addEventListener('click', () => {
        vid.muted = !vid.muted;
        if (!vid.muted && vid.volume === 0) vid.volume = 0.5;
        if (volSlider) volSlider.value = vid.muted ? 0 : vid.volume;
        syncMute();
    });
    function syncMute() {
        const muted = vid.muted || vid.volume === 0;
        muteBtn?.querySelector('.icon-vol').style.setProperty('display', muted ? 'none' : '');
        muteBtn?.querySelector('.icon-muted').style.setProperty('display', muted ? '' : 'none');
        if (volSlider) {
            const pct = muted ? 0 : vid.volume * 100;
            volSlider.style.setProperty('--pct', pct + '%');
        }
    }

    // ── Progress + Resume save ─────────────────────
    const resumeKey = `kv_pos_${animeId}_${currentEpNum}`;
    let _saveTimer = null;

    function updateWatchHistory() {
        if (!vid.duration || vid.currentTime < 5) return;
        try {
            const history = JSON.parse(localStorage.getItem('kv_history') || '[]');
            const entry = {
                id: animeId,
                ep: currentEpNum,
                title: titleOf(animeData),
                epTitle: (episodeData[currentAudio]?.find(e => e.number == currentEpNum)?.title) || `Episode ${currentEpNum}`,
                image: (episodeData[currentAudio]?.find(e => e.number == currentEpNum)?.image) || animeData.coverImage?.large || '',
                pos: Math.floor(vid.currentTime),
                dur: Math.floor(vid.duration),
                time: Date.now()
            };
            // Remove existing entry for this anime to bump it to front
            const filtered = history.filter(item => item.id !== animeId);
            filtered.unshift(entry);
            // Keep last 20 items
            localStorage.setItem('kv_history', JSON.stringify(filtered.slice(0, 20)));
        } catch (e) { console.error('History save error', e); }
    }

    // ── AniList Auto-Sync ──────────────────────────
    let _alSynced = false;
    // _notifiedAnimes + _lastEpToast are module-level (defined above)

    async function notifyTracking() {
        if (!localStorage.getItem('kv_token') || !currentEpNum) return;
        const epKey = `${animeId}:${currentEpNum}`;

        // Duplicate guard: same episode already toasted (e.g. server auto-switch)
        if (_lastEpToast === epKey) return;

        // Already initialized for this anime — show toast + silently update progress
        if (_notifiedAnimes.has(animeId)) {
            _lastEpToast = epKey;
            const mediaId = parseInt(animeId);
            if (!isNaN(mediaId) && localStorage.getItem('kv_token')) {
                // Fire-and-forget: update progress immediately, no pre-check needed
                fetch('/api/anilist/save', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${localStorage.getItem('kv_token')}`
                    },
                    body: JSON.stringify({ mediaId: mediaId, status: 'CURRENT', progress: currentEpNum })
                }).then(() => console.log(`[AniList] Progress updated → Ep ${currentEpNum}`))
                    .catch(e => console.error('[AniList] Progress update error:', e));
            }
            if (window.showToast) {
                showToast("AniList", `Now tracking: Ep ${currentEpNum} · ${titleOf(animeData)}`);
            }
            return;
        }

        // First time for this anime — call the API (sets status + checks prev_status)
        try {
            const mediaId = parseInt(animeId);
            if (isNaN(mediaId)) return;

            console.log('[AniList] First-time notify for media:', mediaId, 'ep:', currentEpNum);
            const res = await fetch('/api/anilist/save', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${localStorage.getItem('kv_token')}`
                },
                body: JSON.stringify({ mediaId: mediaId, status: 'CURRENT', progress: currentEpNum })
            });

            const result = await res.json();
            if (res.ok) {
                _notifiedAnimes.add(animeId); // mark as initialized this session
                _lastEpToast = epKey;
                if (window.showToast) {
                    const prevStatus = result.prev_status;
                    if (result.is_new || !prevStatus) {
                        showToast("AniList", `Added to AniList: ${titleOf(animeData)}`);
                        setTimeout(() => showToast("AniList", `▶ Tracking Episode ${currentEpNum}`), 1800);
                    } else if (prevStatus === 'PLANNING') {
                        showToast("AniList", `Started Watching: ${titleOf(animeData)}`);
                        setTimeout(() => showToast("AniList", `▶ Tracking Episode ${currentEpNum}`), 1800);
                    } else {
                        showToast("AniList", `Now tracking: Ep ${currentEpNum} · ${titleOf(animeData)}`);
                    }
                }
            } else {
                console.warn('[AniList] Tracking update failed:', result.error || result);
            }
        } catch (e) { console.error('[AniList Notice Error]', e); }
    }

    vid.addEventListener('play', () => {
        notifyTracking();
        _alSynced = false; // reset so syncToAnilist runs for each new episode
        if (_firstPlaySaved) return;
        setTimeout(() => {
            if (vid.currentTime > 0) { updateWatchHistory(); _firstPlaySaved = true; }
        }, 1000);
    });
    async function syncToAnilist() {
        if (_alSynced) return;
        const token = localStorage.getItem('kv_token');
        if (!token) return;

        try {
            const mediaId = parseInt(animeId);
            if (isNaN(mediaId)) return;

            const res = await fetch('/api/anilist/save', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    mediaId: mediaId,
                    progress: currentEpNum,
                    status: 'CURRENT'
                })
            });
            if (res.ok) {
                _alSynced = true;
                console.log(`[AniList] Progress synced → Episode ${currentEpNum}`);
            }
        } catch (e) { console.error('[AniList Sync Error]', e); }
    }

    vid.addEventListener('timeupdate', () => {
        if (!vid.duration) return;
        const pct = (vid.currentTime / vid.duration) * 100;

        // Auto-sync to AniList at 90%
        if (pct > 90 && !_alSynced) {
            syncToAnilist();
        }

        if (seekSlider) { seekSlider.value = pct; }
        if (progressWrap) { progressWrap.style.setProperty('--pct', pct + '%'); }
        if (playBar) playBar.style.width = pct + '%';
        if (timeEl) timeEl.textContent = `${fmt(vid.currentTime)} / ${fmt(vid.duration)}`;

        // Save position every ~3s (throttled) and also on pause
        clearTimeout(_saveTimer);
        _saveTimer = setTimeout(() => {
            if (vid.currentTime > 3 && (vid.duration - vid.currentTime) > 5) {
                try {
                    localStorage.setItem(resumeKey, Math.floor(vid.currentTime));
                    updateWatchHistory();
                } catch { }
            }
        }, 3000);
    });

    // Also save immediately when user pauses
    vid.addEventListener('pause', () => {
        if (vid.currentTime > 3 && vid.duration && (vid.duration - vid.currentTime) > 5) {
            try {
                localStorage.setItem(resumeKey, Math.floor(vid.currentTime));
                updateWatchHistory();
            } catch { }
        }
    });

    // Resume from saved position once metadata is available
    vid.addEventListener('canplay', () => {
        try {
            const saved = parseInt(localStorage.getItem(resumeKey));
            if (saved > 5 && vid.duration && saved < vid.duration - 10) {
                vid.currentTime = saved;
            }
        } catch { }
    }, { once: true });

    // Clear on end
    vid.addEventListener('ended', () => {
        syncToAnilist(); // Ensure sync on end
        try {
            localStorage.removeItem(resumeKey);
            // Optionally remove from history or mark as finished
            const history = JSON.parse(localStorage.getItem('kv_history') || '[]');
            const filtered = history.filter(item => item.id !== animeId);
            localStorage.setItem('kv_history', JSON.stringify(filtered));
        } catch { }
    });
    vid.addEventListener('progress', () => {
        if (!vid.duration || !bufBar) return;
        let buf = 0;
        for (let i = 0; i < vid.buffered.length; i++) {
            if (vid.buffered.start(i) <= vid.currentTime) buf = vid.buffered.end(i);
        }
        bufBar.style.width = ((buf / vid.duration) * 100) + '%';
    });

    seekSlider?.addEventListener('input', () => {
        if (vid.duration) vid.currentTime = (seekSlider.value / 100) * vid.duration;
        seekSlider.style.setProperty('--pct', seekSlider.value + '%');
    });

    // Seek tooltip on hover
    progressWrap?.addEventListener('mousemove', e => {
        if (!vid.duration || !tooltip) return;
        const rect = progressWrap.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        tooltip.textContent = fmt(frac * vid.duration);
        tooltip.style.left = (frac * 100) + '%';
        tooltip.style.opacity = '1';
    });
    progressWrap?.addEventListener('mouseleave', () => { if (tooltip) tooltip.style.opacity = '0'; });

    // ── Auto-hide controls ────────────────────────
    function showControls() {
        controls?.classList.remove('kv-hidden');
        shell.style.cursor = '';
        clearTimeout(playerCtrlTimer);
        if (!vid.paused) {
            playerCtrlTimer = setTimeout(() => {
                controls?.classList.add('kv-hidden');
                shell.style.cursor = 'none';
                if (settPanel) settPanel.style.display = 'none';
            }, 3000);
        }
    }

    let lastTouchTime = 0;
    shell.addEventListener('touchstart', () => { lastTouchTime = Date.now(); }, { passive: true });

    function showControlsOnMove() {
        // If a touch happened within 500ms, ignore the synthetic mouse events it generates
        if (Date.now() - lastTouchTime < 500) return;
        showControls();
    }

    shell.addEventListener('mousemove', showControlsOnMove);
    shell.addEventListener('mouseenter', showControlsOnMove);

    // ── Fullscreen ────────────────────────────────
    fsBtn?.addEventListener('click', () => {
        if (!document.fullscreenElement) {
            shell.requestFullscreen?.() || shell.webkitRequestFullscreen?.();
        } else {
            document.exitFullscreen?.() || document.webkitExitFullscreen?.();
        }
    });
    document.addEventListener('fullscreenchange', () => {
        const isFull = !!document.fullscreenElement;
        if (fsBtn) {
            fsBtn.querySelector('.icon-fs').style.display = isFull ? 'none' : '';
            fsBtn.querySelector('.icon-exit-fs').style.display = isFull ? '' : 'none';
        }
    });

    // ── Keyboard shortcuts ────────────────────────
    document.addEventListener('keydown', e => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
        if (e.key === ' ' || e.key === 'k') { e.preventDefault(); vid.paused ? vid.play() : vid.pause(); }
        if (e.key === 'ArrowRight') { e.preventDefault(); vid.currentTime = Math.min(vid.duration, vid.currentTime + 5); }
        if (e.key === 'ArrowLeft') { e.preventDefault(); vid.currentTime = Math.max(0, vid.currentTime - 5); }
        if (e.key === 'm') { vid.muted = !vid.muted; syncMute(); }
        if (e.key === 'f') { fsBtn?.click(); }
    });

    // ── Speed options ──────────────────────────────
    if (speedOpts) {
        speedOpts.innerHTML = SPEEDS.map(s =>
            `<button class="kv-opt${s === 1 ? ' active' : ''}" data-speed="${s}">${s}x</button>`
        ).join('');
        speedOpts.addEventListener('click', e => {
            const btn = e.target.closest('.kv-opt[data-speed]');
            if (!btn) return;
            const speed = parseFloat(btn.dataset.speed);
            vid.playbackRate = speed;
            if (curSpeedLabel) curSpeedLabel.textContent = speed + 'x';
            speedOpts.querySelectorAll('.kv-opt').forEach(b => b.classList.toggle('active', b === btn));
            // Optional: Close or go back after selection
            setTimeout(() => showSettPage('main'), 300);
        });
    }

    // Quality options...
    function buildQuality(levels, current, mode) {
        if (!qualOpts) return;
        // qualSect is now qualBtn in the new structure
        if (!levels || levels.length <= 1) {
            if (qualBtn) qualBtn.style.display = 'none';
            return;
        }
        if (qualBtn) qualBtn.style.display = '';

        const fresh = qualOpts.cloneNode(false);
        qualOpts.parentNode.replaceChild(fresh, qualOpts);
        fresh.innerHTML = levels.map(l =>
            `<button class="kv-opt${l.label === current ? ' active' : ''}" data-label="${l.label}">${l.label}</button>`
        ).join('');
        fresh.addEventListener('click', e => {
            const btn = e.target.closest('.kv-opt[data-label]');
            if (!btn) return;
            const label = btn.dataset.label;
            if (curQualLabel) curQualLabel.textContent = label;
            fresh.querySelectorAll('.kv-opt').forEach(b => b.classList.toggle('active', b === btn));
            if (mode === 'url') {
                const target = levels.find(l => l.label === label);
                if (target?.url) playHLS(target.url, levels.map(x => ({ quality: x.label, url: x.url })));
            } else if (mode === 'level' && hlsInstance) {
                const lv = levels.find(l => l.label === label);
                if (lv != null) { hlsInstance.currentLevel = lv.idx; hlsInstance.loadLevel = lv.idx; }
            }
            setTimeout(() => showSettPage('main'), 300);
        });
    }
    shell._buildQuality = buildQuality;

    // Initial sync
    syncPlay();
    syncMute();
    if (volSlider) {
        volSlider.value = vid.muted ? 0 : vid.volume;
        volSlider.style.setProperty('--pct', (vid.muted ? 0 : vid.volume * 100) + '%');
    }
}

function playHLS(rawUrl, allStreams = null) {
    const playerArea = $('#player-area');
    if (!playerArea) return;

    if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }

    // Extract referer for this URL from the API stream data (if available)
    const streamReferer = allStreams?.find(s => s.url === rawUrl)?.referer || null;
    const proxiedUrl = proxyM3u8(rawUrl, streamReferer);

    // Create bare video element (no native controls)
    const video = document.createElement('video');
    video.id = 'hls-video';
    video.crossOrigin = 'anonymous';
    video.autoplay = true;
    video.playsInline = true;
    video.style.cssText = 'width:100%;height:100%;background:#000;display:block;';

    patchMSECodec();

    // Build the custom shell around the video
    buildCustomPlayer(playerArea, video);

    // Re-find shell and video after DOM rebuild
    const shell = playerArea.querySelector('.kv-player');
    const vid = playerArea.querySelector('#hls-video');
    if (!vid) return;

    if (Hls.isSupported()) {
        hlsInstance = new Hls({ enableWorker: true, lowLatencyMode: false });

        hlsInstance.on(Hls.Events.ERROR, (e, d) => {
            if (d.fatal) {
                if (d.type === Hls.ErrorTypes.MEDIA_ERROR) {
                    hlsInstance.swapAudioCodec();
                    hlsInstance.recoverMediaError();
                } else {
                    console.warn('[HLS] Fatal error, trying next server:', d.type, d.details);
                    tryNextServer(activeServerKey);
                }
            }
        });

        hlsInstance.on(Hls.Events.MANIFEST_PARSED, (e, data) => {
            vid.play().catch(() => { });

            if (shell?._buildQuality) {
                if (allStreams && allStreams.length > 1 && allStreams.some(s => s.quality)) {
                    // Per-quality m3u8 URLs from the API — use those labels
                    const currentQ = allStreams.find(s => s.url === rawUrl)?.quality || allStreams[0].quality;
                    shell._buildQuality(
                        allStreams.map(s => ({ label: s.quality || '?', url: s.url })),
                        currentQ,
                        'url'
                    );
                } else {
                    // True adaptive stream — use HLS.js level heights
                    const seen = new Set();
                    const unique = data.levels
                        .map((l, i) => ({ idx: i, label: l.height ? `${l.height}p` : (l.name || `${i + 1}`) }))
                        .filter(l => { if (seen.has(l.label)) return false; seen.add(l.label); return true; });
                    const cur = unique.find(l => l.idx === hlsInstance.currentLevel)?.label
                        || unique.slice(-1)[0]?.label || '';
                    shell._buildQuality(unique, cur, 'level');
                }
            }
        });

        hlsInstance.loadSource(proxiedUrl);
        hlsInstance.attachMedia(vid);
    } else if (vid.canPlayType('application/vnd.apple.mpegurl')) {
        vid.src = proxiedUrl;
        vid.play().catch(() => { });
    } else {
        playerArea.innerHTML = `<div class="player-unsupported">HLS not supported in this browser.</div>`;
    }
}

function playEmbed(url) {
    const playerArea = $('#player-area');
    if (!playerArea) return;

    // Destroy HLS if running
    if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }

    // Direct iframe — no proxy
    playerArea.innerHTML = `
        <div style="position:relative;width:100%;height:100%;background:#000;">
            <iframe
                id="embed-frame"
                src="${url}"
                allowfullscreen
                allow="autoplay; fullscreen; picture-in-picture"
                referrerpolicy="origin"
                style="width:100%;height:100%;border:none;display:block;"
                onerror="document.getElementById('embed-error')?.style.setProperty('display','flex')">
            </iframe>
            <div id="embed-error" style="display:none;position:absolute;inset:0;background:#0d0d0d;flex-direction:column;align-items:center;justify-content:center;gap:14px;">
                <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="1.5"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
                <span style="color:#94a3b8;font-size:0.9rem;">This embed can't be displayed here.</span>
                <a href="${url}" target="_blank" rel="noopener"
                   style="color:#7c3aed;font-weight:600;font-size:0.85rem;text-decoration:none;border:1px solid rgba(124,58,237,0.4);padding:6px 18px;border-radius:999px;">
                    ↗ Open in new tab
                </a>
            </div>
        </div>`;
}

function setPlayerLoading() {
    if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
    const playerArea = $('#player-area');
    if (!playerArea) return;

    // Find the currently selected episode's image
    const eps = episodeData?.[currentAudio] || [];
    const ep = eps.find(e => e.id === currentEpId || e.number === currentEpNum);
    const bgImage = ep?.image || animeData?.bannerImage || animeData?.coverImage?.large || '';

    playerArea.innerHTML = `
        <div style="position:relative;width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#000;">
            ${bgImage ? `<img src="${bgImage}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0.4;filter:blur(4px);" alt="Loading">` : ''}
            <div style="position:relative;display:flex;flex-direction:column;align-items:center;gap:14px;z-index:2;">
                <img class="player-loading-gif" src="assets/loading.gif" alt="Loading" width="72" height="72">
                <span style="color:#fff;font-size:0.95rem;font-weight:600;text-shadow:0 2px 8px rgba(0,0,0,0.8);">Loading Episode…</span>
            </div>
        </div>`;
}

function setPlayerError() {
    const playerArea = $('#player-area');
    if (!playerArea) return;
    playerArea.innerHTML = `
        <div style="width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0d0d0d;gap:12px;">
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="1.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
            <span style="color:#ef4444;font-size:0.95rem;font-weight:600;">No streams available</span>
            <span style="color:#64748b;font-size:0.82rem;">Try another episode or check back later.</span>
        </div>`;
}

function setServerLoading(show) {
    const el = $('#server-loading');
    if (el) el.style.display = show ? 'flex' : 'none';
}

function showServerError(msg) {
    const el = $('#server-error');
    if (!el) return;
    el.textContent = msg;
    el.style.display = 'block';
}

function hideServerError() {
    const el = $('#server-error');
    if (el) el.style.display = 'none';
}

let _msePatched = false;
function patchMSECodec() {
    if (_msePatched || typeof MediaSource === 'undefined') return;
    _msePatched = true;
    const _orig = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (mimeType) {
        return _orig.call(this, mimeType.replace('mp4a.40.1', 'mp4a.40.2'));
    };
}
// ── Toggles ──────────────────────────────────────────────────────
function initAudioToggle() {
    $$('.audio-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const audio = btn.dataset.audio;
            if (currentAudio === audio) return;
            currentAudio = audio;
            $$('.audio-btn').forEach(b => b.classList.toggle('active', b.dataset.audio === audio));
            displayedCount = 20;
            const searchInput = $('#ep-search-input');
            if (searchInput) searchInput.value = '';
            renderEpisodes();

            // Sync player to the same episode number in the new audio language
            if (currentEpNum) {
                const eps = episodeData[currentAudio] || [];
                const targetEp = eps.find(e => e.number == currentEpNum);

                if (targetEp) {
                    switchEpisode(targetEp.id, targetEp.number, targetEp.title || `Episode ${targetEp.number}`, false, !!targetEp.filler);
                } else if (eps.length > 0) {
                    // Fall back to EP 1 if their current episode isn't in this audio track
                    const first = eps[0];
                    switchEpisode(first.id, first.number, first.title || `Episode ${first.number}`, false, !!first.filler);
                }
            }
        });
    });
}

// ── Header / Mobile / Search ─────────────────────────────────────
function initHeader() {
    const header = document.getElementById('header');
    if (header) {
        window.addEventListener('scroll', () => {
            header.classList.toggle('scrolled', window.scrollY > 20);
        }, { passive: true });
    }
}

function initMobileMenu() {
    const btn = document.getElementById('mobile-menu-btn');
    const nav = document.getElementById('mobile-nav');
    if (!btn || !nav) return;
    btn.addEventListener('click', () => {
        btn.classList.toggle('open');
        nav.classList.toggle('open');
    });
    document.addEventListener('click', e => {
        if (!e.target.closest('#header')) {
            btn.classList.remove('open');
            nav.classList.remove('open');
        }
    });
}

let searchTimer = null;
function initSearch() {
    const input = document.getElementById('search-input');
    const box = document.getElementById('autocomplete');
    if (!input || !box) return;
    input.addEventListener('input', () => {
        const q = input.value.trim();
        clearTimeout(searchTimer);
        if (q.length < 2) { box.classList.remove('open'); return; }
        searchTimer = setTimeout(async () => {
            try {
                const data = await Chanime.suggest(q);
                const items = Array.isArray(data) ? data : (data.suggestions || data.results || data.data || []);
                if (!items.length) { box.classList.remove('open'); return; }
                box.innerHTML = items.slice(0, 7).map(a => {
                    const t = typeof a.title === 'string' ? a.title : (a.title?.english || a.title?.romaji || 'Unknown');
                    return `
                    <div class="autocomplete-item" onclick="location.href='anime.html?id=${a.id}'">
                        <img src="${a.poster || a.coverImage?.large || ''}" alt="${t}" loading="lazy">
                        <div>
                            <div class="autocomplete-item-title">${t}</div>
                            <div class="autocomplete-item-meta">${a.format || ''} ${a.year || a.seasonYear || ''}</div>
                        </div>
                    </div>`;
                }).join('');
                box.classList.add('open');
            } catch { box.classList.remove('open'); }
        }, 280);
    });
    input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && input.value.trim()) location.href = `browse.html?q=${encodeURIComponent(input.value.trim())}`;
        if (e.key === 'Escape') box.classList.remove('open');
    });
    document.addEventListener('click', e => {
        if (!e.target.closest('.search-wrap')) box.classList.remove('open');
    });
}

// ── Boot ─────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
    initHeader();
    initSearch();
    initMobileMenu();
    initAudioToggle();
    loadAnime();
});
// ── Recommendations ───────────────────────────────────────────────
async function loadRecommendations() {
    const list = $('#rec-list');
    if (!list) return;

    // Use animeData.id if it's numeric (Anilist ID), otherwise use the slug animeId
    const targetId = (animeData && !isNaN(animeData.id)) ? animeData.id : animeId;
    if (!targetId) return;

    try {
        const url = `https://yumero-api.vercel.app/anime/${targetId}/recommendations`;
        console.log('Fetching Yumero recs:', url);
        let res = await fetch(url);

        // Fallback to internal API if external fails
        if (!res.ok) {
            console.warn('Yumero API failed, falling back to internal...');
            const internalData = await Chanime.recs(targetId);
            renderRecs(internalData.recommendations || internalData || []);
            return;
        }

        const data = await res.json();
        renderRecs(data.recommendations || []);
    } catch (e) {
        console.error('Failed to load Yumero recs', e);
        // Final fallback try
        try {
            const internalData = await Chanime.recs(targetId);
            renderRecs(internalData.recommendations || internalData || []);
        } catch (e2) {
            list.innerHTML = '<div style="color:var(--text-muted);font-size:0.82rem;padding:10px 0;">Failed to load recommendations.</div>';
        }
    }
}

function renderRecs(recs) {
    const list = $('#rec-list');
    if (!list) return;
    const finalRecs = recs.slice(0, 10);
    if (!finalRecs.length) {
        list.innerHTML = '<div style="color:var(--text-muted);font-size:0.82rem;padding:10px 0;">No recommendations available.</div>';
        return;
    }

    list.innerHTML = finalRecs.map(r => {
        const m = r.mediaRecommendation || r; // Support both Yumero and internal structures
        if (!m) return '';
        const title = m.title?.english || m.title?.romaji || m.title?.native || m.title || 'Unknown';
        const img = m.coverImage?.large || m.coverImage?.extraLarge || m.image || m.poster || '';
        const type = m.format || m.type || 'TV';
        const eps = m.episodes || m.totalEpisodes || m.total || '?';
        const score = (m.averageScore || m.rating) ? `★ ${(m.averageScore || m.rating * 10) / 10}` : '';
        const id = m.id || (m.url ? m.url.split('/').pop() : '');

        return `
        <a class="rec-item" href="anime.html?id=${id}">
            <img class="rec-poster" src="${img}" alt="${title}" onerror="this.src='https://via.placeholder.com/60x85?text=?'" loading="lazy">
            <div class="rec-info">
                <div class="rec-title">${title}</div>
                <div class="rec-meta">
                    <span>${type}</span>
                    <span>&bull;</span>
                    <span>${eps} Eps</span>
                    ${score ? `<span>&bull;</span><span style="color:var(--accent-v2)">${score}</span>` : ''}
                </div>
            </div>
        </a>`;
    }).join('');
}
