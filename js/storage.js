// Storage manager — localStorage + backend config API for persistence

const STORAGE_KEY = 'chatter_config_v1';

const DEFAULT_CONFIG = {
    twitchChannel: '',
    youtubeChannelId: '',
    youtubeChannelHandle: '',
    layoutMode: 'unified',
    readMarkerEnabled: true,
    scrollToReadArrow: true,
    tickStyle: 'check',
    fontSize: 15,
    fontFamily: 'default',
    lineHeight: 1.4,
    chatDensity: 'standard',
    emoteSize: 1.4,
    badgeSize: 18,
    sfxEnabled: true,
    featuresVisible: true,
    showTimestamps: true,
    timeFormat: '24h',
    showSeconds: true,
    showPlatformBadge: true,
    showAvatars: true,
    showUserBadges: true,
    animSpeed: 'normal',
    rowStyle: 'none',
    maxMessages: 500,
    highlightKeywords: '',
    highlightMention: true,
    accentColor: '#78a8ff',
    bgTheme: 'default',
    bgCustomColor: '#1a1a2e',
    twitchOAuth: { enabled: false, clientId: '', accessToken: '', username: '', userId: '', avatarUrl: '', tokenExpiry: null, moderatorEnabled: false },
    youtubeOAuth: { enabled: false, apiKey: '', apiKeys: [], clientId: '', clientSecret: '', accessToken: '', refreshToken: '', tokenExpiry: null },
    mutes: [],
    showMuteIndicator: true,
    defaultTimeoutSeconds: 600
};

const StorageManager = {
    _lastSaved: null,
    _saveCount: 0,
    _onSaveCallbacks: [],
    _apiBase: (window.location.protocol === 'http:' || window.location.protocol === 'https:') ? '/api/config' : null,

    load() {
        // On HTTP origin, try backend API first (sync XHR so config is ready before init)
        if (this._apiBase) {
            try {
                var xhr = new XMLHttpRequest();
                xhr.open('GET', this._apiBase, false);
                xhr.send();
                if (xhr.status === 200) {
                    var parsed = JSON.parse(xhr.responseText);
                    var merged = this._mergeDefaults(parsed);
                    localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
                    return merged;
                }
            } catch (e) {
                // Fall through to localStorage
            }
        }
        try {
            var raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return { ...DEFAULT_CONFIG };
            var parsed = JSON.parse(raw);
            return this._mergeDefaults(parsed);
        } catch (e) {
            console.error('[Storage] Load failed:', e);
            return { ...DEFAULT_CONFIG };
        }
    },

    _mergeDefaults(saved) {
        const result = { ...DEFAULT_CONFIG };
        for (const key of Object.keys(saved)) {
            if (key in DEFAULT_CONFIG) {
                if (DEFAULT_CONFIG[key] && typeof DEFAULT_CONFIG[key] === 'object' && !Array.isArray(DEFAULT_CONFIG[key]) &&
                    saved[key] && typeof saved[key] === 'object' && !Array.isArray(saved[key])) {
                    result[key] = { ...DEFAULT_CONFIG[key], ...saved[key] };
                } else {
                    result[key] = saved[key];
                }
            }
        }
        return result;
    },

    // Async-load from backend API (called once at startup)
    async initFromApi() {
        if (!this._apiBase) return;
        try {
            const resp = await fetch(this._apiBase);
            if (!resp.ok) return;
            const remote = await resp.json();
            this._lastSaved = Date.now();
            // Merge remote config into localStorage
            const merged = this._mergeDefaults(remote);
            localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
        } catch (e) {
            console.debug('[Storage] API load unavailable, using localStorage');
        }
    },

    save(config) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
            this._lastSaved = Date.now();
            this._saveCount++;
            this._notifySave('saved');
            // Also persist to backend API if available
            this._apiSave(config);
        } catch (e) {
            console.error('[Storage] Save failed:', e);
            this._notifySave('error');
        }
    },

    _apiSave(config) {
        if (!this._apiBase) return;
        fetch(this._apiBase, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(config)
        }).catch(() => {});
    },

    createBackup() {},
    restoreBackup() { return null; },
    clearBackups() {},

    exportConfig() {
        return JSON.stringify(this.load(), null, 2);
    },

    exportConfigFile() {
        const blob = new Blob([this.exportConfig()], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `chatter-config-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    },

    importConfig(jsonString) {
        try {
            const parsed = JSON.parse(jsonString);
            if (typeof parsed !== 'object' || parsed === null) throw new Error('Invalid config');
            const merged = this._mergeDefaults(parsed);
            this.save(merged);
            return { success: true, config: merged };
        } catch (e) {
            return { success: false, error: e.message };
        }
    },

    importConfigFile(file) {
        return new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(this.importConfig(e.target.result));
            reader.onerror = () => resolve({ success: false, error: 'Failed to read file' });
            reader.readAsText(file);
        });
    },

    onSave(callback) {
        this._onSaveCallbacks.push(callback);
    },

    _notifySave(status) {
        this._onSaveCallbacks.forEach(cb => {
            try { cb(status, this._lastSaved, this._saveCount); } catch (e) {}
        });
    },

    getSaveInfo() {
        return { lastSaved: this._lastSaved, saveCount: this._saveCount };
    }
};

window.StorageManager = StorageManager;

// On HTTP(S) origin, pull config from backend API to restore persisted settings
if (StorageManager._apiBase) {
    StorageManager.initFromApi();
}
