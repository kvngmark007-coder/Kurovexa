const API_BASE = '/api/anime';
const RECAPTCHA_SITE_KEY = '6LfzHX8sAAAAAN70WElpj4nM__wxhllZQNZCAFGb';

async function getReCaptchaToken(action) {
    try {

        for (let i = 0; i < 20 && typeof grecaptcha === 'undefined'; i++) {
            await new Promise(r => setTimeout(r, 100));
        }
        if (typeof grecaptcha === 'undefined') return null;
        await new Promise(r => grecaptcha.ready(r));
        return await grecaptcha.execute(RECAPTCHA_SITE_KEY, { action });
    } catch (e) {
        console.warn('[reCAPTCHA v3 API] token error:', e);
        return null;
    }
}

class CryptoManager {
    constructor() {
        this.key = null;
        this.keyB64 = null;
        this.initPromise = this.init();
        this.initialized = false;
    }

    async init() {
        const meta = document.querySelector('meta[name="k-session"]');
        if (!meta || !meta.content) {
            console.warn("[Crypto] No session key found, falling back to unencrypted API if possible.");
            this.initialized = true;
            return;
        }

        this.keyB64 = meta.content;
        try {
            const rawKey = this.base64ToArrayBuffer(this.keyB64);
            this.key = await window.crypto.subtle.importKey(
                "raw",
                rawKey,
                { name: "AES-GCM" },
                false,
                ["encrypt", "decrypt"]
            );
            this.initialized = true;
            console.log("[Crypto] Session key initialized successfully");
        } catch (e) {
            console.error("[Crypto] Key import failed:", e);
            this.initialized = true;
        }
    }

    base64ToArrayBuffer(base64) {
        const binary_string = window.atob(base64);
        const len = binary_string.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binary_string.charCodeAt(i);
        }
        return bytes.buffer;
    }

    arrayBufferToBase64(buffer) {
        let binary = '';
        const bytes = new Uint8Array(buffer);
        for (let i = 0; i < bytes.byteLength; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return window.btoa(binary);
    }

    async encryptPayload(obj) {
        if (!this.key) return null;
        const iv = window.crypto.getRandomValues(new Uint8Array(12));
        const encoded = new TextEncoder().encode(JSON.stringify(obj));

        const cipherBuffer = await window.crypto.subtle.encrypt(
            { name: "AES-GCM", iv: iv },
            this.key,
            encoded
        );

        const payload = new Uint8Array(iv.length + cipherBuffer.byteLength);
        payload.set(iv, 0);
        payload.set(new Uint8Array(cipherBuffer), iv.length);

        return this.arrayBufferToBase64(payload);
    }

    async decryptResponse(base64Str) {
        if (!this.key) return null;
        const buffer = this.base64ToArrayBuffer(base64Str);
        const bytes = new Uint8Array(buffer);

        const iv = bytes.slice(0, 12);
        const ct = bytes.slice(12);

        const decryptedBuffer = await window.crypto.subtle.decrypt(
            { name: "AES-GCM", iv: iv },
            this.key,
            ct
        );
        return decryptedBuffer; // Raw bytes (may be gzipped)
    }
}

const cryptoInstance = new CryptoManager();

async function decompressGzip(buffer) {
    if (typeof DecompressionStream !== 'undefined') {
        try {
            const ds = new DecompressionStream('gzip');
            const writer = ds.writable.getWriter();
            writer.write(new Uint8Array(buffer));
            writer.close();
            const response = new Response(ds.readable);
            return await response.arrayBuffer();
        } catch (e) {
            console.warn('[Crypto] Gzip decompression failed, falling back to raw buffer', e);
            return buffer;
        }
    }

    console.warn("[Crypto] DecompressionStream not supported");
    return buffer;
}

async function fetchAPI(path) {
    // Wait for crypto initialization to complete
    await cryptoInstance.initPromise;
    
    if (!cryptoInstance.initialized) {
        console.warn("[fetchAPI] Crypto initialization failed, falling back to unencrypted");
    }

    if (cryptoInstance.key && cryptoInstance.keyB64) {
        // Use encrypted secure proxy

        const payload = {
            path: path,
            method: 'GET',
            query: {},
            body: null,
            version: '0.1.0'
        };

        const encryptedB64 = await cryptoInstance.encryptPayload(payload);
        try {
            const res = await fetch(`/api/secure/pipe?e=${encodeURIComponent(encryptedB64)}`);

            if (!res.ok) throw new Error(`HTTP ${res.status}`);

            const responseB64 = await res.text();
            const decryptedBytes = await cryptoInstance.decryptResponse(responseB64);

            try {
                const decompressedBytes = await decompressGzip(decryptedBytes);
                const jsonText = new TextDecoder().decode(decompressedBytes);
                return JSON.parse(jsonText);
            } catch (e) {
                console.error("[Crypto] Failed to decompress/parse response", e);
                throw e;
            }
        } catch (e) {
            console.error("[fetchAPI] Secure proxy request failed:", e);
            // Fallback to unencrypted
            console.warn("[fetchAPI] Falling back to unencrypted API after secure pipe failure");
        }
    }
    
    // Fallback: use unencrypted API
    const headers = {};
    const res = await fetch(API_BASE + path, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

const Chanime = {
    spotlight: () => fetchAPI('/spotlight'),
    trending: (page = 1, per = 20) => fetchAPI(`/trending?page=${page}&per_page=${per}`),
    popular: (page = 1, per = 20) => fetchAPI(`/popular?page=${page}&per_page=${per}`),
    upcoming: (page = 1, per = 20) => fetchAPI(`/upcoming?page=${page}&per_page=${per}`),
    recent: (page = 1, per = 20) => fetchAPI(`/recent?page=${page}&per_page=${per}`),
    schedule: (page = 1) => fetchAPI(`/schedule?page=${page}`),
    search: (q, page = 1, per = 20) => fetchAPI(`/search?query=${encodeURIComponent(q)}&page=${page}&per_page=${per}`),
    suggest: (q) => fetchAPI(`/suggestions?query=${encodeURIComponent(q)}`),
    filter: (params = {}) => {
        const url = new URL('http://api/filter'); // Dummy base for URLSearchParams
        Object.entries(params).forEach(([key, val]) => {
            if (Array.isArray(val)) {
                val.forEach(v => url.searchParams.append(key, v));
            } else {
                url.searchParams.append(key, val);
            }
        });
        return fetchAPI(`/filter?${url.searchParams.toString()}`);
    },
    info: (id) => fetchAPI(`/info/${id}`),
    chars: (id) => fetchAPI(`/anime/${id}/characters`),
    recs: (id) => fetchAPI(`/anime/${id}/recommendations`),
    episodes: (id) => fetchAPI(`/episodes/${id}`),
    watch: (provider, anilistId, audio, episodeId) =>
        fetchAPI(`/watch/${provider}/${anilistId}/${audio}/${episodeId}`),
};

window.Chanime = Chanime;

function showToast(title, message, type = 'success') {
    let container = document.getElementById('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    toast.className = `toast-item ${type}`;

    const icon = type === 'error' ?
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>' :
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';

    toast.innerHTML = `
        <div class="toast-icon">${icon}</div>
        <div class="toast-content">
            <div class="toast-title">${title}</div>
            <div class="toast-message">${message}</div>
        </div>
        <button class="toast-close" onclick="this.parentElement.remove()">✕</button>
    `;

    container.appendChild(toast);

    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(20px)';
        setTimeout(() => toast.remove(), 400);
    }, 4000);
}
window.showToast = showToast;
