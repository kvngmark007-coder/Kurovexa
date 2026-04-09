// profile.js - Chanime Asset Customizer Logic

let currentAssets = { avatars: {}, backgrounds: {} };
let profileData = null;

let modalType = ''; // 'avatar' | 'background'
let pendingSelectionUrl = null;

document.addEventListener('DOMContentLoaded', async () => {
    // 1. Authenticate user
    const token = localStorage.getItem('kv_token');
    if (!token) {
        window.location.href = 'index.html';
        return;
    }

    try {
        const res = await fetch('/api/auth/me', {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!res.ok) throw new Error("Not logged in");
        profileData = await res.json();

        // Render current data
        const usernameEl = document.getElementById('profile-username');
        usernameEl.textContent = profileData.username;
        usernameEl.classList.remove('skeleton-text');
        usernameEl.style.minWidth = 'auto';

        const emailEl = document.getElementById('profile-email');
        emailEl.textContent = profileData.email;
        emailEl.classList.remove('skeleton-text');
        emailEl.style.minWidth = 'auto';

        const banner = document.getElementById('profile-banner');
        if (profileData.bg_url) {
            banner.style.backgroundImage = `url('${profileData.bg_url}')`;
        } else {
            // Default Premium Banner
            banner.style.backgroundImage = "url('https://static.crunchyroll.com/assets/wallpaper/1920x600/crbrand_product_multipleprofilesbackgroundassets_4k-01.png')";
        }

        const avatarImg = document.getElementById('profile-avatar-img');
        const avatarInit = document.getElementById('profile-avatar-initial');
        if (profileData.avatar_url) {
            avatarImg.src = profileData.avatar_url;
            avatarImg.style.display = 'block';
            avatarInit.style.display = 'none';
        } else {
            avatarInit.textContent = profileData.initial;
            avatarInit.style.display = 'block';
            avatarImg.style.display = 'none';
        }

        // ── AniList Dash Logic ──
        if (profileData.anilist_username) {
            document.getElementById('anilist-badge').style.display = 'flex';
            document.getElementById('anilist-username-text').textContent = profileData.anilist_username;
            document.getElementById('al-dashboard').style.display = 'flex';
            loadAnilistStats();
            loadAnilistLists();
        } else {
            document.getElementById('connect-anilist-prompt').style.display = 'flex';
        }

    } catch (err) {
        console.error("Auth check failed:", err);
        window.location.href = 'index.html';
    }

    // Initialize list filters
    document.querySelectorAll('.al-list-btn').forEach(btn => {
        btn.onclick = () => {
            document.querySelectorAll('.al-list-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            renderAnilistList(btn.dataset.status);
        };
    });

    // Local filter search
    document.getElementById('al-filter-title').oninput = (e) => {
        const val = e.target.value.toLowerCase();
        document.querySelectorAll('.al-anime-card').forEach(card => {
            const title = card.querySelector('.al-anime-title').textContent.toLowerCase();
            card.style.display = title.includes(val) ? '' : 'none';
        });
    };


    // 2. Preload Assets from Backend in background
    fetch('/api/auth/assets')
        .then(r => r.json())
        .then(data => {
            currentAssets = data;
        });

    // Close modal when clicking outside content box
    document.getElementById('asset-modal').addEventListener('click', closeAssetModal);

    // Initialize Profile Navigation interactivity
    initProfileNav();
});

function initProfileNav() {
    const input = document.getElementById('search-input');
    if (input) {
        input.addEventListener('keydown', e => {
            if (e.key === 'Enter' && input.value.trim()) window.location.href = `browse.html?q=${encodeURIComponent(input.value.trim())}`;
        });
    }

    const mInput = document.getElementById('mobile-search-input');
    if (mInput) {
        mInput.addEventListener('keydown', e => {
            if (e.key === 'Enter' && mInput.value.trim()) window.location.href = `browse.html?q=${encodeURIComponent(mInput.value.trim())}`;
        });
    }

    const btn = document.getElementById('mobile-menu-btn');
    const nav = document.getElementById('mobile-nav');
    if (btn && nav) {
        btn.addEventListener('click', () => { btn.classList.toggle('open'); nav.classList.toggle('open'); });
        document.addEventListener('click', e => {
            if (!e.target.closest('#header')) { btn.classList.remove('open'); nav.classList.remove('open'); }
        });
    }

    // Scroll-aware header — same behaviour as home/anime pages
    const header = document.getElementById('header');
    if (header) {
        const onScroll = () => header.classList.toggle('scrolled', window.scrollY > 20);
        window.addEventListener('scroll', onScroll, { passive: true });
        onScroll(); // Apply immediately in case page is already scrolled
    }
}

function openAssetModal(type) {
    modalType = type;
    pendingSelectionUrl = null;

    const title = type === 'avatar' ? 'Select Profile Avatar' : 'Select Background Banner';
    document.getElementById('asset-modal-title').textContent = title;

    const gridContainer = document.getElementById('asset-grid-container');
    gridContainer.innerHTML = '';

    const assetsData = type === 'avatar' ? currentAssets.avatars : currentAssets.backgrounds;
    const gridClass = type === 'avatar' ? 'avatar-grid' : 'bg-grid';

    // Sort categories alphabetically
    const categories = Object.keys(assetsData).sort();

    if (categories.length === 0) {
        gridContainer.innerHTML = '<div class="loading-center"><img src="assets/loading.gif" alt="Loading" width="28" height="28"><span>Loading assets... please try again in a moment.</span></div>';
    }

    categories.forEach(category => {
        const urls = assetsData[category];
        if (!urls || urls.length === 0) return;

        const catDiv = document.createElement('div');
        catDiv.className = 'asset-category';

        // Native rendering by Anime Name (like SS)
        const catTitle = document.createElement('h3');
        catTitle.textContent = category;
        catDiv.appendChild(catTitle);

        const grid = document.createElement('div');
        grid.className = `asset-grid ${gridClass}`;

        urls.forEach(url => {
            const item = document.createElement('div');
            item.className = 'asset-item';

            // Mark selected if it matches user's current
            const isCurrent = (type === 'avatar' && url === profileData.avatar_url) ||
                (type === 'background' && url === profileData.bg_url);
            if (isCurrent) item.classList.add('selected');

            const img = document.createElement('img');
            img.src = url;
            img.loading = 'lazy';
            item.appendChild(img);

            // Interaction
            item.onclick = () => selectAsset(item, url);
            grid.appendChild(item);
        });

        catDiv.appendChild(grid);
        if (category === "Crunchyroll Brand" || category === "General") {
            gridContainer.prepend(catDiv); // Put brand at top
        } else {
            gridContainer.appendChild(catDiv);
        }
    });

    document.getElementById('asset-save-btn').disabled = true;

    // Trigger animation frame overlay
    const modalOverlay = document.getElementById('asset-modal');
    modalOverlay.style.display = 'flex';
    requestAnimationFrame(() => {
        modalOverlay.classList.add('active');
    });
}

function closeAssetModal() {
    const modalOverlay = document.getElementById('asset-modal');
    modalOverlay.classList.remove('active');
    // small setTimeout to allow transition to run
    setTimeout(() => {
        if (!modalOverlay.classList.contains('active')) {
            modalOverlay.style.display = '';
        }
    }, 400);
}

function selectAsset(itemDiv, url) {
    document.querySelectorAll('.asset-item').forEach(i => i.classList.remove('selected'));

    itemDiv.classList.add('selected');
    pendingSelectionUrl = url;
    document.getElementById('asset-save-btn').disabled = false;
}

async function saveAssetSelection() {
    if (!pendingSelectionUrl) return;

    const btn = document.getElementById('asset-save-btn');
    btn.innerHTML = '<span class="loader-spinner" style="width:16px;height:16px;border-width:2px;"></span> Saving...';
    btn.disabled = true;

    const payload = {};
    if (modalType === 'avatar') payload.avatar_url = pendingSelectionUrl;
    if (modalType === 'background') payload.bg_url = pendingSelectionUrl;

    try {
        const res = await fetch('/api/auth/profile', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${localStorage.getItem('kv_token')}`
            },
            body: JSON.stringify(payload)
        });

        if (res.ok) {
            // Apply Live DOM Updates
            if (modalType === 'avatar') {
                profileData.avatar_url = pendingSelectionUrl;
                document.getElementById('profile-avatar-img').src = pendingSelectionUrl;
                document.getElementById('profile-avatar-img').style.display = 'block';
                document.getElementById('profile-avatar-initial').style.display = 'none';

                // Refresh Top Navbar Avatar Globally
                if (window.renderAuthNav) await window.initAuth();
            } else {
                profileData.bg_url = pendingSelectionUrl;
                document.getElementById('profile-banner').style.backgroundImage = `url('${pendingSelectionUrl}')`;
            }

            // Fire Toast Notification
            if (window.showToast) {
                showToast("Profile Updated", `Your ${modalType} has been successfully updated.`);
            }
            closeAssetModal();
        } else {
            throw new Error("Failed to save");
        }
    } catch (e) {
        console.error(e);
        if (window.showToast) {
            showToast("Update Failed", "Could not save your changes. Try again later.", "error");
        } else {
            alert("Error saving profile update.");
        }
    } finally {
        btn.textContent = 'Save Selection';
    }
}

async function loadAnilistStats() {
    try {
        const r = await fetch('/api/anilist/stats', { headers: { 'Authorization': `Bearer ${localStorage.getItem('kv_token')}` } });
        const d = await r.json();
        const s = d.data?.User?.statistics?.anime;
        if (s) {
            document.getElementById('al-total-anime').textContent = s.count;
            document.getElementById('al-days-watched').textContent = (s.minutesWatched / 1440).toFixed(1);
            document.getElementById('al-mean-score').textContent = s.meanScore.toFixed(2);
        }
    } catch (e) { console.error(e); }
}

let fullAlLists = [];
async function loadAnilistLists() {
    const grid = document.getElementById('al-anime-grid');
    grid.innerHTML = '<div class="loader-spinner" style="grid-column: 1/-1; margin: 40px auto; border-color: rgba(124, 58, 237, 0.5);"></div>';
    try {
        const r = await fetch('/api/anilist/lists', { headers: { 'Authorization': `Bearer ${localStorage.getItem('kv_token')}` } });
        const d = await r.json();
        fullAlLists = d.data?.MediaListCollection?.lists || [];
        renderAnilistList('ALL');
    } catch (e) { grid.innerHTML = '<p style="grid-column: 1/-1; text-align:center; opacity:0.5;">Failed to load lists.</p>'; }
}

function renderAnilistList(status) {
    const grid = document.getElementById('al-anime-grid');
    grid.innerHTML = '';

    let entries = [];
    if (status === 'ALL') {
        fullAlLists.forEach(l => {
            entries = entries.concat(l.entries);
        });
    } else {
        const list = fullAlLists.find(l => l.entries[0]?.status === status) || { entries: [] };
        entries = list.entries;
    }

    if (entries.length === 0) {
        grid.innerHTML = `<p style="grid-column: 1/-1; text-align:center; padding: 40px; opacity:0.5;">No anime in this category.</p>`;
        return;
    }

    // Header for List View
    const header = document.createElement('div');
    header.className = 'al-list-header';
    header.innerHTML = `
        <div style="text-align:center;">•</div>
        <div>Poster</div>
        <div>Title</div>
        <div style="text-align:center;">Score</div>
        <div style="text-align:center;">Progress</div>
    `;
    grid.appendChild(header);

    const listContainer = document.createElement('div');
    listContainer.className = 'al-anime-list';

    entries.forEach(entry => {
        const m = entry.media;
        const item = document.createElement('div');
        item.className = 'al-list-item';
        // status dot
        const dot = `<div class="al-status-dot ${entry.status}"></div>`;
        const scoreVal = entry.score > 0 ? entry.score : '-';
        const progressVal = `${entry.progress} / ${m.episodes || '?'}`;

        item.innerHTML = `
            ${dot}
            <img class="al-list-thumb" src="${m.coverImage.large}" loading="lazy">
            <div class="al-list-title">${m.title.romaji || m.title.english}</div>
            <div class="al-list-score" style="text-align:center;">${scoreVal}</div>
            <div class="al-list-progress" style="text-align:center;">${(entry.progress !== null && entry.progress !== undefined) ? entry.progress : 0} / ${m.episodes || '?'}</div>
        `;

        item.onclick = (e) => {
            e.preventDefault();
            openAlEditModal(entry);
        };
        listContainer.appendChild(item);
    });
    grid.appendChild(listContainer);
}

// ── AniList Edit Modal Logic ──
let activeEditEntry = null;

function openAlEditModal(entry) {
    activeEditEntry = entry;
    const m = entry.media;

    document.getElementById('al-edit-img').src = m.coverImage.large;
    document.getElementById('al-edit-title').textContent = m.title.romaji || m.title.english;
    document.getElementById('al-edit-total-eps').textContent = m.episodes || '?';

    document.getElementById('al-edit-status').value = entry.status;
    document.getElementById('al-edit-progress').value = entry.progress;
    document.getElementById('al-edit-score').value = entry.score;
    document.getElementById('al-edit-notes').value = entry.notes || '';
    document.getElementById('al-edit-repeat').value = entry.repeat || 0;

    // Dates (AniList uses {year, month, day})
    const fmtDate = (d) => {
        if (!d || !d.year) return '';
        return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
    };
    document.getElementById('al-edit-start').value = fmtDate(entry.startedAt);
    document.getElementById('al-edit-end').value = fmtDate(entry.completedAt);

    const modal = document.getElementById('al-edit-modal');
    modal.style.display = 'flex';
    setTimeout(() => modal.classList.add('active'), 10);

    // Connect buttons
    document.getElementById('al-save-entry-btn').onclick = saveAlEdit;
    document.getElementById('al-delete-btn').onclick = deleteAlEntry;
}

function closeAlEditModal() {
    const modal = document.getElementById('al-edit-modal');
    modal.classList.remove('active');
    setTimeout(() => modal.style.display = 'none', 300);
    activeEditEntry = null;
}

async function saveAlEdit() {
    if (!activeEditEntry) return;
    const btn = document.getElementById('al-save-entry-btn');
    const oldText = btn.textContent;
    btn.innerHTML = '<span class="loader-spinner" style="width:16px;height:16px;border-width:2px;"></span> Saving...';
    btn.disabled = true;

    const parseDate = (val) => {
        if (!val) return null;
        const [y, m, d] = val.split('-').map(Number);
        return { year: y, month: m, day: d };
    };

    const payload = {
        mediaId: activeEditEntry.media.id,
        status: document.getElementById('al-edit-status').value,
        progress: parseInt(document.getElementById('al-edit-progress').value),
        score: parseFloat(document.getElementById('al-edit-score').value),
        notes: document.getElementById('al-edit-notes').value,
        repeat: parseInt(document.getElementById('al-edit-repeat').value),
        startedAt: parseDate(document.getElementById('al-edit-start').value),
        completedAt: parseDate(document.getElementById('al-edit-end').value)
    };

    try {
        const res = await fetch('/api/anilist/save', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${localStorage.getItem('kv_token')}`
            },
            body: JSON.stringify(payload)
        });

        if (res.ok) {
            if (window.showToast) showToast("Updated", "AniList entry updated successfully.");
            closeAlEditModal();
            loadAnilistLists(); // Refresh
        } else {
            throw new Error("Failed to save");
        }
    } catch (e) {
        console.error(e);
        if (window.showToast) showToast("Error", "Failed to update AniList.", "error");
    } finally {
        btn.textContent = oldText;
        btn.disabled = false;
    }
}

async function deleteAlEntry() {
    console.log('[AniList] deleteAlEntry called for ID:', activeEditEntry?.id);

    if (!activeEditEntry?.id) {
        console.warn('[AniList] Missing entry ID for deletion');
        if (window.showToast) showToast("Error", "Cannot delete: Entry ID missing.", "error");
        return;
    }

    if (!confirm("Are you sure you want to delete this anime from your list?")) return;

    try {
        const res = await fetch('/api/anilist/delete', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${localStorage.getItem('kv_token')}`
            },
            body: JSON.stringify({ id: activeEditEntry.id })
        });

        const result = await res.json();
        console.log('[AniList] Delete Response:', result);

        if (res.ok) {
            if (window.showToast) showToast("Deleted", "Entry removed from your AniList.");
            closeAlEditModal();
            loadAnilistLists();
        } else {
            if (window.showToast) showToast("Delete Failed", result.error || "Server error", "error");
        }
    } catch (e) {
        console.error('[AniList Delete Error]', e);
        if (window.showToast) showToast("Error", "Check console for details.", "error");
    }
}

