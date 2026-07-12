// Chatter Application Controller

document.addEventListener('DOMContentLoaded', () => {
    // YouTube OAuth constants (declared first so the capture below can reference them).
    // The redirect URI is the app's own origin root — this is what must be registered in
    // Google Cloud Console as an Authorized Redirect URI. When Google redirects the OAuth
    // popup back here, the capture block below detects the result, hands it to the running
    // Chatter instance (via localStorage) and closes the popup, so the full app never
    // reopens as a second window.
    const YT_OAUTH_REDIRECT = window.location.origin;
    const YT_OAUTH_STORAGE_KEY = 'chatterYtOAuth';

    // Clear any stale/empty OAuth result left over from a previous normal page load,
    // otherwise the poll would read it and report a false "no_code" failure.
    try {
        const _prev = localStorage.getItem(YT_OAUTH_STORAGE_KEY);
        if (_prev) {
            const _p = JSON.parse(_prev);
            if (!_p.code && (!_p.error || _p.error === 'no_code')) localStorage.removeItem(YT_OAUTH_STORAGE_KEY);
        }
    } catch (e) { /* ignore */ }

    // If Google redirected back here with an OAuth result (same origin), capture it into
    // localStorage so the running Chatter instance (which polls it) can complete the flow.
    // This landing is a popup opened via window.open(), so close it immediately (or show a
    // tiny message if the browser blocks close()) instead of booting the whole app again.
    try {
        const _ytParams = new URLSearchParams(window.location.search);
        const _ytCode = _ytParams.get('code');
        const _ytErr = _ytParams.get('error');
        if (_ytCode || _ytErr) {
            localStorage.setItem(YT_OAUTH_STORAGE_KEY, JSON.stringify({
                code: _ytCode || '',
                state: _ytParams.get('state') || '',
                error: _ytErr || null
            }));
            history.replaceState({}, document.title, window.location.pathname);

            document.documentElement.innerHTML =
                '<body style="margin:0;display:flex;align-items:center;justify-content:center;' +
                'min-height:100vh;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;' +
                'background:#1a1a2e;color:#fff;text-align:center;">' +
                '<div><h2 style="color:' + (_ytCode ? '#2ed573' : '#ff4757') + ';margin:0 0 8px;">' +
                (_ytCode ? '\u2713 YouTube authorized' : '\u2717 Authorization failed') + '</h2>' +
                '<p style="color:#888;font-size:14px;">You can close this window.</p></div></body>';

            setTimeout(() => { try { window.close(); } catch (e) { /* ignore */ } }, 600);
            return; // Do NOT initialize the full app in this popup
        }
    } catch (e) { /* ignore */ }

    // Internal app state
    const state = {
        _config: StorageManager.load(),
        get config() {
            return this._config;
        },
        set config(val) {
            this._config = val;
        },
        twitchStatus: 'offline',
        youtubeStatus: 'offline',
        lastReadUnifiedId: null,
        lastReadSplitIds: {
            twitch: null,
            youtube: null
        },
        messageLog: [],
        splitMessageLog: {
            twitch: [],
            youtube: []
        },
        mutedLog: []
    };

    // Save config to localStorage
    const saveConfig = () => {
        StorageManager.save(state.config);
    };

    // Simple Lucide icon creation
    const initIcons = (root = document) => {
        if (typeof lucide === 'undefined' || !lucide.createIcons) {
            return;
        }
        try {
            const icons = root.querySelectorAll('[data-lucide]:not([data-lucide-initialized])');
            if (icons.length === 0) return;
            icons.forEach(el => el.setAttribute('data-lucide-initialized', 'true'));
            lucide.createIcons();
        } catch (e) {
            console.warn('Lucide error:', e);
        }
    };

    // Modern toast notifications (replaces native alert() for success/info messages)
    const TOAST_ICONS = { success: 'check-circle', info: 'info', warning: 'alert-triangle', error: 'x-circle' };
    const showToast = (message, opts = {}) => {
        const { type = 'info', title = '', duration = 4200 } = opts;
        let container = document.getElementById('toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'toast-container';
            container.className = 'toast-container';
            document.body.appendChild(container);
        }

        const toast = document.createElement('div');
        toast.className = `toast ${type}`;
        toast.setAttribute('role', 'status');

        const icon = document.createElement('i');
        icon.setAttribute('data-lucide', TOAST_ICONS[type] || TOAST_ICONS.info);
        icon.className = 'toast-icon';

        const body = document.createElement('div');
        body.className = 'toast-body';
        if (title) {
            const t = document.createElement('div');
            t.className = 'toast-title';
            t.textContent = title;
            body.appendChild(t);
        }
        const msg = document.createElement('div');
        msg.className = 'toast-message';
        msg.textContent = message;
        body.appendChild(msg);

        const closeBtn = document.createElement('button');
        closeBtn.className = 'toast-close';
        closeBtn.setAttribute('aria-label', 'Dismiss');
        closeBtn.innerHTML = '&times;';

        toast.appendChild(icon);
        toast.appendChild(body);
        toast.appendChild(closeBtn);
        container.appendChild(toast);
        initIcons(toast);

        let dismissed = false;
        const dismiss = () => {
            if (dismissed) return;
            dismissed = true;
            toast.classList.add('toast-out');
            toast.addEventListener('animationend', () => toast.remove(), { once: true });
            setTimeout(() => toast.remove(), 400);
        };
        closeBtn.addEventListener('click', dismiss);
        if (duration > 0) setTimeout(dismiss, duration);
        return dismiss;
    };

    // Open a URL in the user's default browser (via the native bridge) when running
    // inside Chatter.exe. Falls back to an embedded popup (same-origin redirect capture
    // still works) when no bridge is present (e.g. a static dev server).
    const openLoginUrl = (url) => {
        try {
            if (window.chrome && window.chrome.webview) {
                window.chrome.webview.postMessage(JSON.stringify({ command: 'openExternal', url }));
                return;
            }
        } catch (e) { /* fall through to embedded popup */ }
        window.open(url, '_blank');
    };

    // Any link marked .external-link opens in the user's default browser.
    document.addEventListener('click', (e) => {
        const a = e.target.closest('a.external-link');
        if (!a) return;
        const href = a.getAttribute('href');
        if (!href || !/^https?:\/\//i.test(href)) return;
        e.preventDefault();
        openLoginUrl(href);
    });

    // Read the captured YouTube OAuth result. When the auth page opened in the user's
    // default browser, Google's redirect to http://localhost:8890 is captured by the
    // launcher server-side and exposed at /api/yt-oauth-result. Falls back to same-origin
    // localStorage (embedded-popup flow / static dev servers without the native bridge).
    const readYtOAuthResult = async () => {
        try {
            const resp = await fetch('/api/yt-oauth-result');
            if (resp.ok) {
                const j = await resp.json();
                if (j && (j.code || j.error)) {
                    return { code: j.code || '', state: j.state || '', error: j.error || null };
                }
            }
        } catch (e) { /* endpoint unavailable (dev server) — fall through */ }

        let raw = null;
        try { raw = localStorage.getItem(YT_OAUTH_STORAGE_KEY); } catch (e) { /* blocked */ }
        if (!raw) return null;
        let d = null;
        try { d = JSON.parse(raw); } catch (e) { localStorage.removeItem(YT_OAUTH_STORAGE_KEY); return null; }
        if (!d.code && !d.error) { localStorage.removeItem(YT_OAUTH_STORAGE_KEY); return null; }
        localStorage.removeItem(YT_OAUTH_STORAGE_KEY);
        return { code: d.code || '', state: d.state || '', error: d.error || null };
    };

    // Initialize icons after Lucide loads
    window.addEventListener('load', () => {
        const tryInit = (attempts = 0) => {
            if (typeof lucide !== 'undefined' && lucide.createIcons) {
                lucide.createIcons();
                console.log('Lucide icons initialized');
            } else if (attempts < 20) {
                setTimeout(() => tryInit(attempts + 1), 100);
            } else {
                console.warn('Lucide failed to load');
            }
        };
        tryInit();
    });

    // 1b. Auto-Save Indicator
    let saveIndicatorTimeout = null;
    const showSaveStatus = (status) => {
        const el = dom.saveIndicator;
        if (!el) return;
        el.classList.add('visible');
        el.classList.remove('status-saving', 'status-saved', 'status-error');
        el.classList.add(`status-${status}`);
        el.querySelectorAll('.save-icon').forEach(i => i.classList.remove('active'));
        const icon = el.querySelector(`.save-icon.${status === 'saving' ? 'saving' : status}`);
        if (icon) icon.classList.add('active');
        const text = el.querySelector('.save-text');
        if (text) text.textContent = status === 'saving' ? 'Saving...' : status === 'saved' ? 'Saved' : 'Error';
        if (saveIndicatorTimeout) clearTimeout(saveIndicatorTimeout);
        if (status !== 'error') {
            saveIndicatorTimeout = setTimeout(() => el.classList.remove('visible'), 2000);
        }
    };
    StorageManager.onSave(showSaveStatus);

    // 1c. Keyboard shortcuts — Ctrl+S save, Ctrl+E export, Ctrl+I import
    document.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.key === 's') {
            e.preventDefault();
            StorageManager.save(state.config);
            showSaveStatus('saved');
        }
        if (e.ctrlKey && e.key === 'e') {
            e.preventDefault();
            StorageManager.exportConfigFile();
        }
        if (e.ctrlKey && e.key === 'i') {
            e.preventDefault();
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.json';
            input.onchange = async (ev) => {
                const file = ev.target.files[0];
                if (!file) return;
                const result = await StorageManager.importConfigFile(file);
                if (result.success) {
                    location.reload();
                } else {
                    alert('Import failed: ' + result.error);
                }
            };
            input.click();
        }
    });

    // 2. Initialize Engines
    const twitch = new TwitchConnector(
        (msg) => handleIncomingMessage(msg),
        (status) => handleTwitchStatusChange(status)
    );
    const PLACEHOLDER_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

    twitch.onProfileUpdate = (userId, avatarUrl) => {
        if (!avatarUrl) return;
        const selector = `[data-user-id="${userId}"] .message-avatar`;
        document.querySelectorAll(selector).forEach(img => {
            img.classList.remove('avatar-loading');
            if (img.src !== avatarUrl) {
                img.onerror = function() {
                    this.onerror = null;
                    this.src = PLACEHOLDER_GIF;
                    this.classList.remove('avatar-loading');
                };
                img.src = avatarUrl;
            }
        });
    };

    const youtube = new YouTubeConnector(
        (msg) => handleIncomingMessage(msg),
        (status, detail) => handleYoutubeStatusChange(status, detail)
    );
    youtube.onBulkMessages = (msgs) => handleBulkMessages(msgs);

    const emoteManager = new EmoteManager();
    const badgeManager = new BadgeManager();
    window.badgeManager = badgeManager;

    // 4. DOM Elements Mapping
    const dom = {
        // Connections
        twitchInput: document.getElementById('twitch-channel-input'),
        btnConnectTwitch: document.getElementById('btn-connect-twitch'),
        statusTwitchPill: document.getElementById('status-twitch-pill'),
        statusYoutubePill: document.getElementById('status-youtube-pill'),
        twitchConnStatus: document.getElementById('twitch-conn-status'),
        youtubeConnStatus: document.getElementById('youtube-conn-status'),
        twitchStatusLabel: document.getElementById('twitch-status-label'),
        youtubeStatusLabel: document.getElementById('youtube-status-label'),

        // YouTube OAuth
        toggleYoutubeOauth: document.getElementById('toggle-youtube-oauth'),
        youtubeOauthFields: document.getElementById('youtube-oauth-fields'),
        youtubeClientId: document.getElementById('youtube-client-id'),
        youtubeClientSecret: document.getElementById('youtube-client-secret'),
        ytRedirectHint: document.getElementById('yt-redirect-hint'),
        btnCopyRedirect: document.getElementById('btn-copy-redirect'),
        youtubeApiKey: document.getElementById('youtube-api-key'),
        youtubeChannelHandle: document.getElementById('youtube-channel-handle'),
        btnResolveYoutubeHandle: document.getElementById('btn-resolve-youtube-handle'),
        youtubeHandleHint: document.getElementById('youtube-channel-handle') ? document.getElementById('youtube-handle-hint') : null,
        btnGetYoutubeToken: document.getElementById('btn-get-youtube-token'),
        youtubeLinkedProfile: document.getElementById('youtube-linked-profile'),
        youtubeLinkedUsername: document.getElementById('youtube-linked-username'),
        btnUnlinkYoutube: document.getElementById('btn-unlink-youtube'),
        youtubeUnlinkedActions: document.getElementById('youtube-unlinked-actions'),
        btnTestYoutubeOauth: document.getElementById('btn-test-youtube-oauth'),
        btnConnectYoutube: document.getElementById('btn-connect-youtube'),
        youtubeOauthWarning: document.getElementById('youtube-oauth-warning'),

        // Twitch OAuth
        toggleTwitchOauth: document.getElementById('toggle-twitch-oauth'),
        oauthFields: document.getElementById('oauth-fields'),
        twitchClientId: document.getElementById('twitch-client-id'),
        twitchAccessToken: document.getElementById('twitch-access-token'),
        btnTestTwitchOauth: document.getElementById('btn-test-twitch-oauth'),
        btnGetTwitchToken: document.getElementById('btn-get-twitch-token'),
        twitchLinkedProfile: document.getElementById('twitch-linked-profile'),
        twitchLinkedUsername: document.getElementById('twitch-linked-username'),
        btnUnlinkTwitch: document.getElementById('btn-unlink-twitch'),
        twitchUnlinkedActions: document.getElementById('twitch-unlinked-actions'),
        twitchOauthWarning: document.getElementById('twitch-oauth-warning'),
        
        // Twitch Auth Modal
        oauthModalOverlay: document.getElementById('oauth-modal-overlay'),
        oauthModalCloseBtn: document.getElementById('oauth-modal-close-btn'),
        authModalTitle: document.getElementById('auth-modal-title'),
        authModalIcon: document.getElementById('auth-modal-icon'),
        authInstructions: document.getElementById('auth-instructions'),
        authActivateLink: document.getElementById('auth-activate-link'),
        authOpenLabel: document.getElementById('auth-open-label'),
        authCodeBox: document.getElementById('auth-code-box'),
        authCodeDisplay: document.getElementById('auth-code-display'),
        authTimer: document.getElementById('auth-timer'),
        btnCopyAuthCode: document.getElementById('btn-copy-auth-code'),
        btnOpenActivateUrl: document.getElementById('btn-open-activate-url'),
        
        // Chat Send Input Bar
        chatSendContainer: document.getElementById('chat-send-container'),
        chatSendInput: document.getElementById('chat-send-input'),
        chatSendBtn: document.getElementById('chat-send-btn'),
        sendIndicatorTwitch: document.getElementById('send-indicator-twitch'),
        sendIndicatorYoutube: document.getElementById('send-indicator-youtube'),

        // Layout Views
        btnViewUnified: document.getElementById('btn-view-unified'),
        btnViewSplit: document.getElementById('btn-view-split'),
        unifiedContainer: document.getElementById('unified-feed-container'),
        splitContainer: document.getElementById('split-feed-container'),
        unifiedScroller: document.getElementById('unified-chat-scroller'),
        unifiedMessagesList: document.getElementById('unified-messages-list'),

        // Split Column Lists
        twitchList: document.getElementById('twitch-messages-list'),
        youtubeList: document.getElementById('youtube-messages-list'),

        // Scrollers
        twitchScroller: document.getElementById('twitch-chat-scroller'),
        youtubeScroller: document.getElementById('youtube-chat-scroller'),

        // Read Marker Panel
        toggleReadMarker: document.getElementById('toggle-read-marker'),
        readMarkerSettings: document.getElementById('read-marker-settings'),
        toggleScrollToRead: document.getElementById('toggle-scroll-to-read'),
        btnClearReadMarker: document.getElementById('btn-clear-read-marker'),
        selectTickStyle: document.getElementById('select-tick-style'),

        // Customization Options
        rangeFontSize: document.getElementById('range-font-size'),
        fontSizeVal: document.getElementById('font-size-val'),
        selectChatDensity: document.getElementById('select-chat-density'),
        rangeEmoteSize: document.getElementById('range-emote-size'),
        emoteSizeVal: document.getElementById('emote-size-val'),
        toggleShowTimestamps: document.getElementById('toggle-show-timestamps'),
        toggleShowPlatformBadge: document.getElementById('toggle-show-platform-badge'),
        toggleShowAvatars: document.getElementById('toggle-show-avatars'),
        toggleShowUserBadges: document.getElementById('toggle-show-user-badges'),
        selectAnimSpeed: document.getElementById('select-anim-speed'),
        inputAccentColor: document.getElementById('input-accent-color'),
        bgThemePresets: document.getElementById('bg-theme-presets'),
        bgCustomBtn: document.getElementById('bg-custom-btn'),
        inputBgCustomColor: document.getElementById('input-bg-custom-color'),

        // Customization (new)
        selectFontFamily: document.getElementById('select-font-family'),
        rangeLineHeight: document.getElementById('range-line-height'),
        lineHeightVal: document.getElementById('line-height-val'),
        selectTimeFormat: document.getElementById('select-time-format'),
        toggleShowSeconds: document.getElementById('toggle-show-seconds'),
        selectRowStyle: document.getElementById('select-row-style'),
        rangeMaxMessages: document.getElementById('range-max-messages'),
        maxMessagesVal: document.getElementById('max-messages-val'),
        rangeBadgeSize: document.getElementById('range-badge-size'),
        badgeSizeVal: document.getElementById('badge-size-val'),
        inputHighlightKeywords: document.getElementById('input-highlight-keywords'),
        toggleHighlightMention: document.getElementById('toggle-highlight-mention'),

        // Alert Overlay
        alertOverlay: document.getElementById('alert-overlay'),
        alertTitle: document.getElementById('alert-title'),
        alertMessage: document.getElementById('alert-message'),

        // Titlebar controls
        btnZenToggle: document.getElementById('btn-zen-toggle'),
        btnMinimize: document.getElementById('btn-minimize'),
        btnMaximize: document.getElementById('btn-maximize'),
        btnClose: document.getElementById('btn-close'),
        saveIndicator: document.getElementById('save-indicator'),

        // Toolbar
        toolbarScrollToRead: document.getElementById('toolbar-scroll-to-read'),
        toolbarSearchToggle: document.getElementById('toolbar-search-toggle'),
        toolbarSearchInput: document.getElementById('toolbar-search-input'),

        // Mute Panel
        toolbarMuteToggle: document.getElementById('toolbar-mute-toggle'),
        mutePanel: document.getElementById('mute-panel'),
        mutePanelClose: document.getElementById('mute-panel-close'),
        muteRulesList: document.getElementById('mute-rules-list'),
        muteUsernameInput: document.getElementById('mute-username-input'),
        muteKeywordInput: document.getElementById('mute-keyword-input'),
        muteActionSelect: document.getElementById('mute-action-select'),
        btnAddMute: document.getElementById('btn-add-mute'),
        toggleMuteIndicator: document.getElementById('toggle-mute-indicator'),

        // Muted Feed
        toolbarMuteLogToggle: document.getElementById('toolbar-mute-log-toggle'),
        mutedFeedContainer: document.getElementById('muted-feed-container'),
        mutedCountBadge: document.getElementById('muted-count-badge'),
        btnClearMutedLog: document.getElementById('btn-clear-muted-log'),
        mutedMessagesList: document.getElementById('muted-messages-list'),

        // User Message History Modal
        userModalOverlay: document.getElementById('user-modal-overlay'),
        userModalUsername: document.getElementById('user-modal-username'),
        userModalMessages: document.getElementById('user-modal-messages'),
        userModalClose: document.getElementById('user-modal-close'),
        userModalAvatar: document.getElementById('user-modal-avatar'),
        userModalStats: document.getElementById('user-modal-stats'),

        // Sidebar Footer
        sidebarTip: document.getElementById('sidebar-tip'),
        btnResetApp: document.getElementById('btn-reset-app')
    };

    // Reset everything: settings, saved logins, and the WebView2 browser cache
    // (cookies/localStorage/http cache). Uses the native bridge when available so
    // the browser data is actually cleared; otherwise falls back to a local reset.
    if (dom.btnResetApp) {
        dom.btnResetApp.addEventListener('click', () => {
            const ok = confirm('Reset Chatter? This clears all settings, saved logins, and browser cache, returning the app to a fresh state.');
            if (!ok) return;
            if (window.chrome && window.chrome.webview) {
                window.chrome.webview.postMessage(JSON.stringify({ command: 'reset' }));
                setTimeout(() => location.reload(), 2000);
            } else {
                try { localStorage.clear(); localStorage.removeItem(YT_OAUTH_STORAGE_KEY); } catch (e) { /* ignore */ }
                fetch('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
                    .catch(() => {})
                    .finally(() => location.reload());
            }
        });
    }

    // 5. Apply Initial Settings UI states
    const applyInitialSettings = () => {
        const cfg = state.config;

        // Connection Inputs
        dom.twitchInput.value = cfg.twitchChannel || '';
        if (dom.youtubeChannelHandle) dom.youtubeChannelHandle.value = cfg.youtubeChannelHandle || '';

        // Layout (apply directly, no save cycle)
        const mode = cfg.layoutMode || 'unified';
        dom.btnViewUnified.classList.toggle('active', mode === 'unified');
        dom.btnViewSplit.classList.toggle('active', mode === 'split');
        dom.unifiedContainer.classList.toggle('active', mode === 'unified');
        dom.splitContainer.classList.toggle('active', mode === 'split');

        // Read Marker Toggle (apply directly)
        const readEnabled = cfg.readMarkerEnabled !== false;
        dom.toggleReadMarker.checked = readEnabled;
        const views = [dom.unifiedContainer, dom.splitContainer].filter(el => el);
        views.forEach(v => v.classList.toggle('show-tick-system', readEnabled));
        if (dom.readMarkerSettings) dom.readMarkerSettings.style.display = readEnabled ? 'flex' : 'none';

        // Scroll-to-Read Arrow
        dom.toggleScrollToRead.checked = cfg.scrollToReadArrow !== false;
        updateScrollToReadVisibility();

        // Tick Style
        dom.selectTickStyle.value = cfg.tickStyle || 'check';
        applyTickStyle();

        // Features visibility (zen mode)
        const zenEnabled = cfg.featuresVisible !== false;
        dom.btnZenToggle.classList.toggle('active', zenEnabled);
        dom.btnZenToggle.classList.toggle('zen-active', !zenEnabled);
        toggleFeaturesVisibility(zenEnabled);
        updateZenToggleIcon(!zenEnabled);

        // Customization
        dom.rangeFontSize.value = cfg.fontSize || 15;
        dom.fontSizeVal.textContent = `${cfg.fontSize || 15}px`;
        document.documentElement.style.setProperty('--font-size-base', `${cfg.fontSize || 15}px`);

        dom.selectChatDensity.value = cfg.chatDensity || 'standard';
        setChatDensity(cfg.chatDensity || 'standard');

        // Emote size
        const emoteSize = cfg.emoteSize || 1.4;
        dom.rangeEmoteSize.value = emoteSize;
        dom.emoteSizeVal.textContent = `${emoteSize}em`;
        emoteManager.setEmoteSize(emoteSize);

        // Font family
        const fontFamily = cfg.fontFamily || 'default';
        if (dom.selectFontFamily) dom.selectFontFamily.value = fontFamily;
        applyFontFamily(fontFamily);

        // Line height
        const lineHeight = cfg.lineHeight || 1.4;
        if (dom.rangeLineHeight) dom.rangeLineHeight.value = lineHeight;
        if (dom.lineHeightVal) dom.lineHeightVal.textContent = `${lineHeight}`;
        document.documentElement.style.setProperty('--msg-line-height', `${lineHeight}`);

        // Badge size
        const badgeSize = cfg.badgeSize || 18;
        if (dom.rangeBadgeSize) dom.rangeBadgeSize.value = badgeSize;
        if (dom.badgeSizeVal) dom.badgeSizeVal.textContent = `${badgeSize}px`;
        document.documentElement.style.setProperty('--badge-size', `${badgeSize}px`);

        // Timestamp format & seconds
        if (dom.selectTimeFormat) dom.selectTimeFormat.value = cfg.timeFormat || '24h';
        if (dom.toggleShowSeconds) dom.toggleShowSeconds.checked = cfg.showSeconds !== false;

        // Row style
        const rowStyle = cfg.rowStyle || 'none';
        if (dom.selectRowStyle) dom.selectRowStyle.value = rowStyle;
        applyRowStyle(rowStyle);

        // Max messages
        const maxMessages = cfg.maxMessages || 500;
        if (dom.rangeMaxMessages) dom.rangeMaxMessages.value = maxMessages;
        if (dom.maxMessagesVal) dom.maxMessagesVal.textContent = `${maxMessages}`;

        // Highlights
        if (dom.inputHighlightKeywords) dom.inputHighlightKeywords.value = cfg.highlightKeywords || '';
        if (dom.toggleHighlightMention) dom.toggleHighlightMention.checked = cfg.highlightMention !== false;

        // Show timestamps
        const showTimestamps = cfg.showTimestamps !== false;
        dom.toggleShowTimestamps.checked = showTimestamps;
        document.documentElement.classList.toggle('hide-timestamps', !showTimestamps);

        // Show platform badge
        const showBadge = cfg.showPlatformBadge !== false;
        dom.toggleShowPlatformBadge.checked = showBadge;
        document.documentElement.classList.toggle('hide-platform-badge', !showBadge);

        // Show avatars
        const showAvatars = cfg.showAvatars !== false;
        dom.toggleShowAvatars.checked = showAvatars;
        document.documentElement.classList.toggle('hide-avatars', !showAvatars);

        // Show user badges
        const showUserBadges = cfg.showUserBadges !== false;
        dom.toggleShowUserBadges.checked = showUserBadges;
        document.documentElement.classList.toggle('hide-user-badges', !showUserBadges);

        // Animation speed
        const animSpeed = cfg.animSpeed || 'normal';
        dom.selectAnimSpeed.value = animSpeed;
        if (animSpeed !== 'normal') {
            document.documentElement.classList.add(`anim-speed-${animSpeed}`);
        }

        // Accent color
        dom.inputAccentColor.value = cfg.accentColor || '#78a8ff';

        // Background theme (legacy 'default' now maps to Aurora)
        const bgTheme = (!cfg.bgTheme || cfg.bgTheme === 'default') ? 'aurora' : cfg.bgTheme;
        const bgCustomColor = cfg.bgCustomColor || '#1a1a2e';
        dom.inputBgCustomColor.value = bgCustomColor;
        dom.bgCustomBtn.style.background = bgCustomColor;
        document.querySelectorAll('.bg-preset').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.theme === bgTheme);
        });
        applyBgTheme(bgTheme, bgCustomColor);
        // If theme has no accent mapping (e.g. custom), apply saved accent
        if (!themeAccents[bgTheme] || bgTheme === 'custom') {
            applyAccentColor(dom.inputAccentColor.value);
        }

        const DEFAULT_TWITCH_CLIENT_ID = 'vc4oycdo02qrc1iuzxa22q4qpg0m0u';

        // Twitch OAuth
        dom.toggleTwitchOauth.checked = cfg.twitchOAuth.enabled;
        toggleTwitchOauthFields(cfg.twitchOAuth.enabled);
        // Use the stored custom client ID, or populate the field with the default
        dom.twitchClientId.value = cfg.twitchOAuth.clientId || '';
        dom.twitchClientId.placeholder = `Optional (default built-in)`;
        dom.twitchAccessToken.value = cfg.twitchOAuth.accessToken || '';

        // YouTube OAuth
        dom.toggleYoutubeOauth.checked = cfg.youtubeOAuth.enabled;
        toggleYoutubeOauthFields(cfg.youtubeOAuth.enabled);
        dom.youtubeClientId.value = cfg.youtubeOAuth.clientId || '';
        if (dom.youtubeClientSecret) dom.youtubeClientSecret.value = cfg.youtubeOAuth.clientSecret || '';
        dom.youtubeApiKey.value = cfg.youtubeOAuth.apiKey || '';
        if (dom.ytRedirectHint) dom.ytRedirectHint.textContent = YT_OAUTH_REDIRECT;
        if (cfg.youtubeOAuth.accessToken) {
            youtube.accessToken = cfg.youtubeOAuth.accessToken;
        }
        updateYoutubeAccountStatus();

        // Apply OAuth configs to connectors (always pass credentials for profile fetching)
        const resolvedClientId = cfg.twitchOAuth.clientId || DEFAULT_TWITCH_CLIENT_ID;
        if (cfg.twitchOAuth.accessToken) {
            console.log('[Twitch OAuth] Restoring config:', {
                clientId: resolvedClientId ? `${resolvedClientId.substring(0, 6)}...` : 'MISSING',
                username: cfg.twitchOAuth.username || 'MISSING',
                hasToken: !!cfg.twitchOAuth.accessToken,
                tokenLength: cfg.twitchOAuth.accessToken ? cfg.twitchOAuth.accessToken.length : 0,
                tokenExpiry: cfg.twitchOAuth.tokenExpiry ? new Date(cfg.twitchOAuth.tokenExpiry).toLocaleString() : 'unknown'
            });
            if (cfg.twitchOAuth.tokenExpiry && Date.now() > cfg.twitchOAuth.tokenExpiry) {
                console.warn('[Twitch OAuth] Token EXPIRED at', new Date(cfg.twitchOAuth.tokenExpiry).toLocaleString());
            }
            twitch.setOAuthConfig({
                enabled: cfg.twitchOAuth.enabled,
                clientId: resolvedClientId,
                username: cfg.twitchOAuth.username,
                accessToken: cfg.twitchOAuth.accessToken
            });
        }
        if (cfg.youtubeOAuth.enabled) {
            youtube.setConfig({
                apiKey: cfg.youtubeOAuth.apiKey,
                channelId: cfg.youtubeChannelId,
                accessToken: cfg.youtubeOAuth.accessToken || ''
            });
        }

        // Connect Twitch if channel is configured
        if (cfg.twitchChannel) {
            twitch.connect(cfg.twitchChannel);
        }

        // Connect YouTube if configured
        if (cfg.youtubeOAuth.enabled && cfg.youtubeOAuth.apiKey && cfg.youtubeChannelId) {
            youtube.setConfig({
                apiKey: cfg.youtubeOAuth.apiKey,
                channelId: cfg.youtubeChannelId,
                accessToken: cfg.youtubeOAuth.accessToken || ''
            });
            badgeManager.fetchYouTubeBadges(cfg.youtubeChannelId);
            emoteManager.fetchChannelEmotes(cfg.youtubeChannelId, 'youtube');
            youtube.connect(cfg.youtubeChannelId);
        }

        // Mute indicator toggle
        if (dom.toggleMuteIndicator) {
            dom.toggleMuteIndicator.checked = cfg.showMuteIndicator !== false;
        }

        // Render mute list
        renderMuteList();
        updateMutedLogBadge();
        updateTwitchOAuthStatusUI();
    };

    // Twitch OAuth & Chat Send Status Helpers
    const updateTwitchOAuthStatusUI = () => {
        const oauth = state.config.twitchOAuth;
        const expired = oauth.tokenExpiry && Date.now() > oauth.tokenExpiry;
        if (oauth.enabled && oauth.accessToken) {
            dom.twitchLinkedProfile.style.display = 'block';
            const base = oauth.username ? `@${oauth.username}` : 'Linked';
            dom.twitchLinkedUsername.textContent = expired ? `${base} (token expired \u2014 relink)` : base;
            dom.twitchUnlinkedActions.style.display = 'none';
        } else {
            dom.twitchLinkedProfile.style.display = 'none';
            dom.twitchUnlinkedActions.style.display = 'block';
        }
        // Warning icon: OAuth is on but unusable (unlinked or token expired) — needs relink
        if (dom.twitchOauthWarning) {
            const needsRelink = oauth.enabled && (!oauth.accessToken || expired);
            dom.twitchOauthWarning.style.display = needsRelink ? 'inline-flex' : 'none';
        }
        updateChatSendBarState();
    };

    const updateChatSendBarState = () => {
        const twitchOAuth = state.config.twitchOAuth;
        const youtubeOAuth = state.config.youtubeOAuth;
        
        const isTwitchAvailable = state.twitchStatus === 'active' && twitchOAuth.enabled && twitchOAuth.accessToken;
        const isYoutubeAvailable = state.youtubeStatus === 'active' && youtubeOAuth.enabled && (youtube.accessToken || youtubeOAuth.accessToken);
        
        // Update Twitch indicator
        if (isTwitchAvailable) {
            dom.sendIndicatorTwitch.classList.add('active');
            dom.sendIndicatorTwitch.title = `Twitch: Connected as @${twitchOAuth.username || 'user'}`;
        } else {
            dom.sendIndicatorTwitch.classList.remove('active');
            dom.sendIndicatorTwitch.title = state.twitchStatus === 'active' 
                ? 'Twitch: Connected (Anonymous mode)' 
                : 'Twitch: Disconnected';
        }
        
        // Update YouTube indicator
        if (isYoutubeAvailable) {
            dom.sendIndicatorYoutube.classList.add('active');
            dom.sendIndicatorYoutube.title = `YouTube: Connected`;
        } else {
            dom.sendIndicatorYoutube.classList.remove('active');
            dom.sendIndicatorYoutube.title = 'YouTube: Not Linked/Disconnected';
        }
        
        // Enable/Disable input
        if (isTwitchAvailable || isYoutubeAvailable) {
            dom.chatSendInput.disabled = false;
            dom.chatSendBtn.disabled = false;
            
            const platforms = [];
            if (isTwitchAvailable) platforms.push(`Twitch (@${twitchOAuth.username || 'user'})`);
            if (isYoutubeAvailable) platforms.push('YouTube');
            
            dom.chatSendInput.placeholder = `Send to ${platforms.join(' and ')}...`;
        } else {
            dom.chatSendInput.disabled = true;
            dom.chatSendBtn.disabled = true;
            
            let reason = 'Connect with OAuth to send messages';
            if (state.twitchStatus === 'active' && (!twitchOAuth.enabled || !twitchOAuth.accessToken)) {
                reason = 'Enable Twitch OAuth to send messages';
            } else if (state.twitchStatus === 'offline' && state.youtubeStatus === 'offline') {
                reason = 'Connect to Twitch or YouTube to chat';
            }
            
            dom.chatSendInput.placeholder = `${reason}...`;
            dom.chatSendInput.value = '';
        }
    };

    // 6. UI Handler Functions

    const setLayoutMode = (mode) => {
        state.config.layoutMode = mode;
        saveConfig();

        if (mode === 'unified') {
            dom.btnViewUnified.classList.add('active');
            dom.btnViewSplit.classList.remove('active');
            dom.unifiedContainer.classList.add('active');
            dom.splitContainer.classList.remove('active');
        } else {
            dom.btnViewUnified.classList.remove('active');
            dom.btnViewSplit.classList.add('active');
            dom.unifiedContainer.classList.remove('active');
            dom.splitContainer.classList.add('active');
        }

        // Relayout read divider if exists
        restoreReadDividerLocation();
        initIcons(dom.unifiedContainer);
        initIcons(dom.splitContainer);
    };

    const setChatDensity = (density) => {
        state.config.chatDensity = density;
        saveConfig();

        const listContainers = [
            dom.unifiedMessagesList,
            dom.twitchList,
            dom.youtubeList
        ].filter(el => el);

        listContainers.forEach(container => {
            container.classList.remove('density-cozy', 'density-relaxed', 'density-standard', 'density-compact', 'density-ultra-compact');
            container.classList.add(`density-${density}`);
        });
    };

    const applyFontFamily = (family) => {
        const root = document.documentElement;
        root.classList.remove('font-default', 'font-system', 'font-rounded', 'font-mono', 'font-serif');
        root.classList.add(`font-${family}`);
    };

    const applyRowStyle = (style) => {
        const root = document.documentElement;
        root.classList.remove('row-none', 'row-zebra', 'row-platform-tint');
        root.classList.add(`row-${style}`);
    };

    const toggleReadMarkerSystem = (enabled) => {
        state.config.readMarkerEnabled = enabled;
        saveConfig();

        const views = [dom.unifiedContainer, dom.splitContainer].filter(el => el);
        views.forEach(v => {
            if (enabled) {
                v.classList.add('show-tick-system');
            } else {
                v.classList.remove('show-tick-system');
                // Remove read marker divider from active DOM
                removeReadDividers();
            }
        });

        if (dom.readMarkerSettings) {
            dom.readMarkerSettings.style.display = enabled ? 'flex' : 'none';
        }
        updateScrollToReadVisibility();
    };

    const applyTickStyle = () => {
        const style = state.config.tickStyle || 'check';
        const iconName = style === 'heart' ? 'heart' : 'check';

        [dom.unifiedContainer, dom.splitContainer].filter(Boolean).forEach(container => {
            container.setAttribute('data-style', style);
            container.querySelectorAll('.tick-mark-action i').forEach(icon => {
                icon.setAttribute('data-lucide', iconName);
            });
            container.querySelectorAll('.read-marker-line i').forEach(icon => {
                icon.setAttribute('data-lucide', iconName);
            });
        });

        initIcons(dom.unifiedContainer);
        initIcons(dom.splitContainer);
    };

    const applyAccentColor = (hex) => {
        const r = parseInt(hex.slice(1, 3), 16);
        const g = parseInt(hex.slice(3, 5), 16);
        const b = parseInt(hex.slice(5, 7), 16);
        document.documentElement.style.setProperty('--accent-primary', hex);
        document.documentElement.style.setProperty('--accent-primary-hover', hex);
        document.documentElement.style.setProperty('--accent-primary-bg', `rgba(${r}, ${g}, ${b}, 0.10)`);
        document.documentElement.style.setProperty('--accent-primary-glow', `rgba(${r}, ${g}, ${b}, 0.15)`);
    };

    const themeAccents = {
        midnight: '#7c8aff',
        ocean: '#4fc3f7',
        forest: '#66bb6a',
        rose: '#f48fb1',
        sunset: '#ff8a65',
        nord: '#88c0d0',
        dracula: '#bd93f9',
        light: '#6366f1',
        tokyo: '#7aa2f7',
        catppuccin: '#cba6f7',
        gruvbox: '#fabd2f',
        carbon: '#58a6ff',
        aurora: '#5eead4'
    };

    const applyBgTheme = (theme, customColor) => {
        document.body.classList.remove('bg-theme-midnight', 'bg-theme-ocean', 'bg-theme-forest', 'bg-theme-rose', 'bg-theme-light', 'bg-theme-sunset', 'bg-theme-nord', 'bg-theme-dracula', 'bg-theme-tokyo', 'bg-theme-catppuccin', 'bg-theme-gruvbox', 'bg-theme-carbon');
        if (theme !== 'aurora') {
            document.body.classList.add(`bg-theme-${theme}`);
        }

        // Set preset accent color (unless custom theme)
        if (theme !== 'custom' && themeAccents[theme]) {
            const accent = themeAccents[theme];
            state.config.accentColor = accent;
            dom.inputAccentColor.value = accent;
            applyAccentColor(accent);
        }

        // Reset inline overrides whenever we're NOT using the custom color picker.
        // Inline styles on :root outrank the body.bg-theme-* class rules, so leaving
        // them set would make preset themes appear not to switch.
        if (theme !== 'custom') {
            document.documentElement.style.removeProperty('--bg-main');
            document.documentElement.style.removeProperty('--bg-sidebar');
            document.documentElement.style.removeProperty('--bg-panel');
            document.documentElement.style.removeProperty('--bg-input');
            document.documentElement.style.removeProperty('--bg-surface');
        }
        if (theme === 'custom' && customColor) {
            const r = parseInt(customColor.slice(1, 3), 16);
            const g = parseInt(customColor.slice(3, 5), 16);
            const b = parseInt(customColor.slice(5, 7), 16);
            document.documentElement.style.setProperty('--bg-main', customColor);
            document.documentElement.style.setProperty('--bg-sidebar', `rgba(${r}, ${g}, ${b}, 1.02)`);
            document.documentElement.style.setProperty('--bg-panel', `rgba(${Math.min(r + 8, 255)}, ${Math.min(g + 8, 255)}, ${Math.min(b + 8, 255)}, 1)`);
            document.documentElement.style.setProperty('--bg-input', `rgba(${Math.min(r + 16, 255)}, ${Math.min(g + 16, 255)}, ${Math.min(b + 16, 255)}, 1)`);
            document.documentElement.style.setProperty('--bg-surface', `rgba(${Math.min(r + 24, 255)}, ${Math.min(g + 24, 255)}, ${Math.min(b + 24, 255)}, 1)`);
        }
    };

    const toggleTwitchOauthFields = (enabled) => {
        if (dom.oauthFields) dom.oauthFields.style.display = enabled ? 'block' : 'none';
    };

    const toggleYoutubeOauthFields = (enabled) => {
        if (dom.youtubeOauthFields) dom.youtubeOauthFields.style.display = enabled ? 'block' : 'none';
    };

    const toggleFeaturesVisibility = (enabled) => {
        state.config.featuresVisible = enabled;
        saveConfig();
        
        const appContainer = document.querySelector('.app-container');
        const sidebar = document.querySelector('.sidebar');
        
        if (enabled) {
            appContainer.classList.remove('zen-mode');
            sidebar.classList.remove('features-hidden');
            if (state.preZenWidth && state.preZenHeight) {
                try { window.resizeTo(state.preZenWidth, state.preZenHeight); } catch(e) {}
            }
        } else {
            state.preZenWidth = window.outerWidth;
            state.preZenHeight = window.outerHeight;
            appContainer.classList.add('zen-mode');
            sidebar.classList.add('features-hidden');
            const newWidth = Math.max(400, window.outerWidth - 340);
            try { window.resizeTo(newWidth, window.outerHeight); } catch(e) {}
        }
        
        // Force layout recalculation for scrollers
        setTimeout(() => {
            const scroller = document.querySelector('.chat-scroller');
            if (scroller) scroller.scrollTop = scroller.scrollHeight;
        }, 400);
    };

    const connectTwitchChannel = (chan) => {
        if (!chan) return;
        state.config.twitchChannel = chan;
        saveConfig();
        twitch.connect(chan);
    };

    const setTwitchConnectBtn = (connected) => {
        dom.btnConnectTwitch.textContent = connected ? 'Disconnect' : 'Connect';
        dom.btnConnectTwitch.className = connected ? 'btn-secondary disconnect-btn btn-connect' : 'btn-primary btn-connect';
    };

    let previousTwitchStatus = 'offline';
    const applyConnStatusDot = (el, status) => {
        if (!el) return;
        el.classList.remove('active', 'connecting', 'error');
        if (status === 'active') el.classList.add('active');
        else if (status === 'connecting' || status === 'reconnecting') el.classList.add('connecting');
        else if (status === 'error') el.classList.add('error');
    };
    const handleTwitchStatusChange = (status) => {
        state.twitchStatus = status;
        applyConnStatusDot(dom.twitchConnStatus, status);

        // Update titlebar pill status
        dom.statusTwitchPill.classList.remove('active');
        const textVal = dom.statusTwitchPill.querySelector('.val');

        if (status === 'active') {
            setTwitchConnectBtn(true);
            dom.statusTwitchPill.classList.add('active');
            textVal.textContent = 'Live';
            if (dom.twitchStatusLabel) {
                dom.twitchStatusLabel.textContent = 'Live';
                dom.twitchStatusLabel.classList.add('active');
            }
            if (previousTwitchStatus !== 'active') {
                addSystemMessage('twitch', `Connected to Twitch channel: #${state.config.twitchChannel}`);
            }
            previousTwitchStatus = 'active';
        } else if (status === 'connecting') {
            setTwitchConnectBtn(true);
            textVal.textContent = 'Connecting...';
            if (dom.twitchStatusLabel) {
                dom.twitchStatusLabel.textContent = 'Connecting...';
                dom.twitchStatusLabel.classList.remove('active');
            }
            previousTwitchStatus = 'connecting';
        } else if (status === 'reconnecting') {
            setTwitchConnectBtn(true);
            textVal.textContent = 'Reconnecting...';
            if (dom.twitchStatusLabel) {
                dom.twitchStatusLabel.textContent = 'Reconnecting...';
                dom.twitchStatusLabel.classList.remove('active');
            }
            previousTwitchStatus = 'reconnecting';
        } else if (status === 'error') {
            setTwitchConnectBtn(false);
            textVal.textContent = 'Connection Error';
            if (dom.twitchStatusLabel) {
                dom.twitchStatusLabel.textContent = 'Error';
                dom.twitchStatusLabel.classList.remove('active');
            }
            addSystemMessage('twitch', `Failed to connect to Twitch channel. Check channel spelling.`);
            previousTwitchStatus = 'error';
        } else {
            setTwitchConnectBtn(false);
            textVal.textContent = 'Disconnected';                       // pill inner text
            if (dom.twitchStatusLabel) {
                dom.twitchStatusLabel.textContent = 'Disconnected';    // status label text
                dom.twitchStatusLabel.classList.remove('active');
            }
            previousTwitchStatus = 'offline';
        }
        updateChatSendBarState();
    };

    const setYoutubeConnectBtn = (connected) => {
        dom.btnConnectYoutube.textContent = connected ? 'Disconnect' : 'Connect';
        dom.btnConnectYoutube.className = connected ? 'btn-secondary disconnect-btn btn-connect' : 'btn-primary btn-connect';
    };

    const handleYoutubeStatusChange = (status, detail) => {
        state.youtubeStatus = status;
        applyConnStatusDot(dom.youtubeConnStatus, status);
        
        dom.statusYoutubePill.classList.remove('active');
        const textVal = dom.statusYoutubePill.querySelector('.val');
        
        if (status === 'active') {
            setYoutubeConnectBtn(true);
            dom.statusYoutubePill.classList.add('active');
            textVal.textContent = 'Live';
            if (dom.youtubeStatusLabel) {
                dom.youtubeStatusLabel.textContent = 'Live';
                dom.youtubeStatusLabel.classList.add('active');
            }
            addSystemMessage('youtube', `Connected to YouTube Live Chat`);
        } else if (status === 'connecting') {
            setYoutubeConnectBtn(true);
            textVal.textContent = 'Connecting...';
            if (dom.youtubeStatusLabel) {
                dom.youtubeStatusLabel.textContent = 'Connecting...';
                dom.youtubeStatusLabel.classList.remove('active');
            }
        } else if (status === 'error') {
            setYoutubeConnectBtn(false);
            textVal.textContent = 'Connection Error';
            if (dom.youtubeStatusLabel) {
                dom.youtubeStatusLabel.textContent = 'Error';
                dom.youtubeStatusLabel.classList.remove('active');
            }
            const reason = detail || 'Check API key and channel ID.';
            addSystemMessage('youtube', `Failed to connect to YouTube. ${reason}`);
            showToast(reason, { type: 'error', title: 'YouTube connection failed' });
        } else {
            setYoutubeConnectBtn(false);
            textVal.textContent = 'Disconnected';
            if (dom.youtubeStatusLabel) {
                dom.youtubeStatusLabel.textContent = 'Disconnected';
                dom.youtubeStatusLabel.classList.remove('active');
            }
        }
        updateChatSendBarState();
    };

    const connectYoutubeChannel = (channelId) => {
        if (!channelId) return;
        state.config.youtubeChannelId = channelId;
        saveConfig();
        youtube.setConfig({
            apiKey: state.config.youtubeOAuth.apiKey,
            channelId: channelId,
            accessToken: state.config.youtubeOAuth.accessToken || ''
        });
        badgeManager.fetchYouTubeBadges(channelId);
        emoteManager.fetchChannelEmotes(channelId, 'youtube');
        youtube.connect(channelId);
    };

    // 7. Alert Overlay System
    let alertTimeout = null;

    const showAlertOverlay = (alertData) => {
        if (!dom.alertOverlay) return;
        
        dom.alertTitle.textContent = alertData.title || 'Alert';
        dom.alertMessage.innerHTML = alertData.message || '';
        
        // Clear previous timeout
        if (alertTimeout) clearTimeout(alertTimeout);
        
        // Show overlay
        dom.alertOverlay.classList.add('active');
        
        // Auto-hide after 4 seconds
        alertTimeout = setTimeout(() => {
            dom.alertOverlay.classList.remove('active');
        }, 4000);
    };

    // 8. Message Pipeline
    // Mute check function
    const isMessageMuted = (msg) => {
        const mutes = state.config.mutes || [];
        for (const mute of mutes) {
            if (!mute.enabled) continue;
            const userMatch = mute.username && msg.username.toLowerCase() === mute.username.toLowerCase();
            const keywordMatch = mute.keyword && msg.text.toLowerCase().includes(mute.keyword.toLowerCase());
            if (mute.username && mute.keyword && userMatch && keywordMatch) {
                return { muted: true, action: mute.action, ruleId: mute.id, ruleLabel: `${mute.username}: ${mute.keyword}` };
            }
            if (mute.username && !mute.keyword && userMatch) {
                return { muted: true, action: mute.action, ruleId: mute.id, ruleLabel: mute.username };
            }
            if (!mute.username && mute.keyword && keywordMatch) {
                return { muted: true, action: mute.action, ruleId: mute.id, ruleLabel: mute.keyword };
            }
        }
        return { muted: false };
    };

    const handleIncomingMessage = async (msg) => {
        // Check mute rules first
        const muteResult = isMessageMuted(msg);
        if (muteResult.muted) {
            state.mutedLog.push({ msg, ruleId: muteResult.ruleId, ruleLabel: muteResult.ruleLabel, timestamp: msg.timestamp });
            updateMutedLogBadge();
            if (state.config.showMuteIndicator) {
                renderMutedIndicator(msg, muteResult.ruleLabel);
            }
            return;
        }

        // Prime badge cache before rendering first message from a Twitch channel
        if (msg.platform === 'twitch' && msg.roomId) {
            emoteManager.fetchChannelEmotes(msg.roomId);
            await badgeManager.fetchTwitchBadges(msg.roomId, twitch.oauthConfig);
            // If still no subscriber badges and user has sub badges, try dedicated fetch
            if (msg.isSub || (msg.badges && (msg.badges.includes('subscriber/') || msg.badges.includes('founder/')))) {
                const badgeMap = badgeManager.twitchBadgeCache.get(msg.roomId);
                if (!badgeMap || badgeMap.size === 0) {
                    const subBadge = await badgeManager.fetchTwitchBadgeForSubscriber(msg.roomId, twitch.oauthConfig);
                    if (subBadge) {
                        const map = badgeMap || new Map();
                        map.set('subscriber/0', {
                            image_url_4x: subBadge.url,
                            image_url_2x: subBadge.url,
                            image_url_1x: subBadge.url,
                            title: subBadge.title,
                            description: subBadge.description
                        });
                        badgeManager.twitchBadgeCache.set(msg.roomId, map);
                    }
                }
            }
        }

        // Max limit log array sizes
        const maxUnified = state.config.maxMessages || 500;
        const maxSplit = Math.round(maxUnified * 0.6);
        if (state.messageLog.length >= maxUnified) {
            const removed = state.messageLog.shift();
            const oldEl = document.getElementById(`msg-unified-${removed.id}`);
            if (oldEl) oldEl.remove();
        }

        state.messageLog.push(msg);

        // Guard for platforms that may not exist in splitMessageLog
        if (!state.splitMessageLog[msg.platform]) {
            state.splitMessageLog[msg.platform] = [];
        }

        if (state.splitMessageLog[msg.platform].length >= maxSplit) {
            const removed = state.splitMessageLog[msg.platform].shift();
            const oldEl = document.getElementById(`msg-split-${removed.id}`);
            if (oldEl) oldEl.remove();
        }
        state.splitMessageLog[msg.platform].push(msg);

        // Render message to DOM
        renderMessageDOM(msg);
    };

    const handleBulkMessages = async (msgs) => {
        const unifiedFragment = document.createDocumentFragment();
        const splitFragments = {};

        // Prime badge cache before processing batch messages
        const unseenRooms = new Set();
        for (const msg of msgs) {
            if (msg.platform === 'twitch' && msg.roomId
                && !badgeManager.fetchedChannels.has(`twitch-${msg.roomId}`)
                && !badgeManager.noCredsChannels.has(`twitch-${msg.roomId}`)) {
                unseenRooms.add(msg.roomId);
            }
        }
        if (unseenRooms.size > 0) {
            const fetches = [];
            for (const roomId of unseenRooms) {
                emoteManager.fetchChannelEmotes(roomId);
                fetches.push(badgeManager.fetchTwitchBadges(roomId, twitch.oauthConfig));
            }
            await Promise.all(fetches);
        }

        // Subscriber-specific badge fallback for rooms where general fetch failed
        const subFetchRooms = new Set();
        for (const msg of msgs) {
            if (msg.platform === 'twitch' && msg.roomId && (msg.isSub || (msg.badges && (msg.badges.includes('subscriber/') || msg.badges.includes('founder/'))))) {
                const badgeMap = badgeManager.twitchBadgeCache.get(msg.roomId);
                if (!badgeMap || badgeMap.size === 0) {
                    subFetchRooms.add(msg.roomId);
                }
            }
        }
        const subFetches = [];
        for (const roomId of subFetchRooms) {
            subFetches.push(badgeManager.fetchTwitchBadgeForSubscriber(roomId, twitch.oauthConfig));
        }
        if (subFetches.length > 0) {
            const subResults = await Promise.all(subFetches);
            for (let i = 0; i < subResults.length; i++) {
                const badgeData = subResults[i];
                if (badgeData) {
                    const roomId = [...subFetchRooms][i];
                    const badgeMap = badgeManager.twitchBadgeCache.get(roomId) || new Map();
                    // Store under a generic "subscriber/0" key for easy lookup
                    badgeMap.set('subscriber/0', {
                        image_url_4x: badgeData.url,
                        image_url_2x: badgeData.url,
                        image_url_1x: badgeData.url,
                        title: badgeData.title,
                        description: badgeData.description
                    });
                    badgeManager.twitchBadgeCache.set(roomId, badgeMap);
                }
            }
        }

        for (const msg of msgs) {
            const muteResult = isMessageMuted(msg);
            if (muteResult.muted) {
                state.mutedLog.push({ msg, ruleId: muteResult.ruleId, ruleLabel: muteResult.ruleLabel, timestamp: msg.timestamp });
                continue;
            }

            state.messageLog.push(msg);
            if (!state.splitMessageLog[msg.platform]) state.splitMessageLog[msg.platform] = [];
            state.splitMessageLog[msg.platform].push(msg);

            // Build unified node
            const unifiedNode = createBulkMsgNode(msg, 'msg-unified');
            unifiedFragment.appendChild(unifiedNode);

            // Build split node
            if (!splitFragments[msg.platform]) {
                splitFragments[msg.platform] = { fragment: document.createDocumentFragment(), nodes: [] };
            }
            const splitNode = createBulkMsgNode(msg, 'msg-split');
            splitFragments[msg.platform].fragment.appendChild(splitNode);
            splitFragments[msg.platform].nodes.push(splitNode);
        }

        // Trim message logs if over limit
        const maxUnifiedBulk = state.config.maxMessages || 500;
        const maxSplitBulk = Math.round(maxUnifiedBulk * 0.6);
        while (state.messageLog.length >= maxUnifiedBulk) {
            const removed = state.messageLog.shift();
            const oldEl = document.getElementById(`msg-unified-${removed.id}`);
            if (oldEl) oldEl.remove();
        }
        for (const plat of Object.keys(state.splitMessageLog)) {
            while (state.splitMessageLog[plat].length >= maxSplitBulk) {
                const removed = state.splitMessageLog[plat].shift();
                const oldEl = document.getElementById(`msg-split-${removed.id}`);
                if (oldEl) oldEl.remove();
            }
        }

        // Single DOM append for unified view
        dom.unifiedMessagesList.appendChild(unifiedFragment);
        scrollToBottom(dom.unifiedScroller);

        // Single DOM append per split column
        for (const [platform, data] of Object.entries(splitFragments)) {
            const listColumn = document.getElementById(`${platform}-messages-list`);
            if (listColumn) {
                listColumn.appendChild(data.fragment);
                const scrollerColumn = document.getElementById(`${platform}-chat-scroller`);
                if (scrollerColumn) scrollToBottom(scrollerColumn);
            }
        }

        // Init icons once for all new nodes
        initIcons(dom.unifiedMessagesList);
        for (const data of Object.values(splitFragments)) {
            for (const node of data.nodes) initIcons(node);
        }
    };

    const escapeAttr = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // YouTube member badge markup. If the real badge image is already known we render it;
    // otherwise we emit an (initially empty) placeholder tagged with the author name that
    // gets filled in later by updateYoutubeMemberBadges() once the InnerTube map catches up.
    // No fake fallback badge is shown while we wait.
    const youtubeMemberBadgeHtml = (msg) => {
        if (msg.memberBadgeUrl) {
            const title = msg.memberBadgeTitle || 'YouTube Member';
            return `<img class="user-badge-img" src="${msg.memberBadgeUrl}" title="${escapeAttr(title)}" alt="${escapeAttr(title)}" />`;
        }
        return `<span class="user-badge-pending" data-yt-pending-user="${escapeAttr(msg.username)}"></span>`;
    };

    // Fill in any pending YouTube member badge placeholders whose author now has a
    // real badge in the InnerTube map (retroactively upgrades already-rendered messages).
    const updateYoutubeMemberBadges = () => {
        const pending = document.querySelectorAll('.user-badge-pending');
        if (!pending.length) return;
        pending.forEach((el) => {
            const name = el.dataset.ytPendingUser;
            if (!name) return;
            const b = youtube.memberBadges.get(name);
            if (b && b.url) {
                const img = document.createElement('img');
                img.className = 'user-badge-img';
                img.src = b.url;
                img.title = b.title || 'YouTube Member';
                img.alt = img.title;
                el.replaceWith(img);
            }
        });
    };
    youtube.onMemberBadges = updateYoutubeMemberBadges;

    const formatTimestamp = (date) => {
        const opts = { hour: '2-digit', minute: '2-digit', hour12: state.config.timeFormat === '12h' };
        if (state.config.showSeconds !== false) opts.second = '2-digit';
        return date.toLocaleTimeString([], opts);
    };

    const getHighlightClasses = (msg) => {
        const classes = [];
        const text = msg.text || '';
        const keywords = (state.config.highlightKeywords || '')
            .split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
        if (keywords.length && keywords.some(k => text.toLowerCase().includes(k))) classes.push('highlight-keyword');
        return classes;
    };

    // Wrap @username mentions in the rendered message HTML with a glowing span,
    // skipping anything inside HTML tags (e.g. emote <img>).
    const glowMentions = (html) => {
        if (!html || state.config.highlightMention === false) return html;
        return html.split(/(<[^>]+>)/).map(seg => {
            if (seg.startsWith('<')) return seg;
            return seg.replace(/(^|\s)(@\w+)/g, '$1<span class="mention-glow">$2</span>');
        }).join('');
    };

    const createBulkMsgNode = (msg, targetIdPrefix) => {
        const timestampStr = formatTimestamp(msg.timestamp);
        let platformIcon = 'assets/twitch-logo.svg';
        if (msg.platform === 'youtube') platformIcon = 'assets/yt-logo.svg';

        let badgesHtml = '';
        if (msg.platform === 'twitch' && msg.badges) {
            console.log('[render] processing badges:', msg.badges, 'roomId:', msg.roomId);
            const renderedNames = new Set();
            for (const entry of msg.badges.split(',')) {
                const [name] = entry.split('/');
                if (renderedNames.has(name)) continue;
                console.log('[render] looking up badge entry:', entry);
                let b = badgeManager.getTwitchBadgeByKey(msg.roomId, entry, msg.subscriberMonths);
                if (!b && (entry.startsWith('subscriber/') || entry.startsWith('founder/'))) {
                    console.log('[render] subscriber fallback to /0 for:', entry);
                    b = badgeManager.getTwitchBadgeByKey(msg.roomId, 'subscriber/0', msg.subscriberMonths);
                }
                console.log('[render] badge result for', entry, ':', b ? b.title : 'null');
                if (b) {
                    badgesHtml += `<img class="user-badge-img" src="${b.url}" title="${b.title}" alt="${b.title}" />`;
                    renderedNames.add(name);
                }
            }
            console.log('[render] final badgesHtml length:', badgesHtml.length);
        }
        if (!badgesHtml) {
            if (msg.isMod) {
                const modBadge = badgeManager.getModBadge();
                if (modBadge) {
                    badgesHtml = `<img class="user-badge-img" src="${modBadge.url}" title="${modBadge.title}" alt="${modBadge.title}" />`;
                }
            } else if (msg.platform === 'twitch') {
                if (msg.isSub) {
                    const badge = badgeManager.getTwitchBadge(msg.roomId, msg.badges, msg.subscriberMonths);
                    badgesHtml = `<img class="user-badge-img" src="${(badge || BadgeManager.TWITCH_SUB_BADGE).url}" title="${(badge || BadgeManager.TWITCH_SUB_BADGE).title}" alt="${(badge || BadgeManager.TWITCH_SUB_BADGE).title}" />`;
                }
            } else if (msg.platform === 'youtube') {
                badgesHtml = youtubeMemberBadgeHtml(msg);
            }
        }

        const row = document.createElement('div');
        row.className = `message-row platform-${msg.platform}`;
        row.id = `${targetIdPrefix}-${msg.id}`;
        row.dataset.msgId = msg.id;
        row.dataset.platform = msg.platform;
        row.dataset.timestamp = msg.timestamp.getTime();
        if (msg.userId) row.dataset.userId = msg.userId;
        if (msg.isSuperchat) row.classList.add('is-superchat');
        getHighlightClasses(msg).forEach(c => row.classList.add(c));

        const avatarUrl = msg.avatarUrl || PLACEHOLDER_GIF;
        const isPlaceholder = !msg.avatarUrl;
        const superchatBadge = msg.isSuperchat ? `<span class="superchat-amount">SuperChat ${msg.superchatAmount}</span>` : '';

        row.innerHTML = `
            <img src="${avatarUrl}" class="message-avatar ${isPlaceholder ? 'avatar-loading' : ''}" alt="Avatar"
                 onerror="this.onerror=null;this.src='${PLACEHOLDER_GIF}';this.classList.remove('avatar-loading')"/>
            <div class="message-content-wrapper">
                <div class="message-meta">
                    <span class="message-timestamp">${timestampStr}</span>
                    <span class="platform-badge ${msg.platform}"><img class="platform-logo" src="${platformIcon}" alt="${msg.platform}" /></span>
                    ${badgesHtml}
                    <span class="message-username" style="color: ${msg.color}">${msg.username}</span>
                </div>
                <div class="message-text">
                    ${superchatBadge}${glowMentions(emoteManager.renderMessage(msg.text, msg.emotes || ''))}
                </div>
            </div>
            <button class="tick-mark-action" title="Mark read up to here">
                <i data-lucide="${state.config.tickStyle === 'heart' ? 'heart' : 'check'}"></i>
            </button>
        `;

        const tickBtn = row.querySelector('.tick-mark-action');
        tickBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            tickBtn.classList.add('marked');
            const currentId = targetIdPrefix.includes('unified') ? state.lastReadUnifiedId : state.lastReadSplitIds[msg.platform];
            if (currentId) {
                const currentEl = document.getElementById(`${targetIdPrefix}-${currentId}`);
                if (currentEl && parseInt(currentEl.dataset.timestamp || '0') >= msg.timestamp.getTime()) return;
            }
            applyReadMarker(msg.id, msg.platform, targetIdPrefix.includes('unified'));
        });

        const usernameEl = row.querySelector('.message-username');
        if (usernameEl) {
            usernameEl.addEventListener('click', (e) => {
                e.stopPropagation();
                openUserModal(msg.username);
            });
        }

        return row;
    };

    const renderMutedIndicator = (msg, ruleLabel) => {
        const timestampStr = formatTimestamp(msg.timestamp);
        const createIndicator = (targetIdPrefix) => {
            const row = document.createElement('div');
            row.className = `message-row muted-indicator platform-${msg.platform}`;
            row.id = `${targetIdPrefix}-muted-${msg.id}`;
            row.dataset.msgId = msg.id;
            row.dataset.platform = msg.platform;
            row.dataset.muted = 'true';
            row.innerHTML = `
                <span class="muted-indicator-text">
                    <i data-lucide="eye-off"></i> Message hidden by mute rule
                </span>
            `;
            return row;
        };

        const unifiedScrolled = isScrolledToBottom(dom.unifiedScroller);
        const unifiedNode = createIndicator('msg-unified');
        dom.unifiedMessagesList.appendChild(unifiedNode);
        if (unifiedScrolled) scrollToBottom(dom.unifiedScroller);

        const listColumn = document.getElementById(`${msg.platform}-messages-list`);
        const scrollerColumn = document.getElementById(`${msg.platform}-chat-scroller`);
        let splitNode = null;
        if (listColumn && scrollerColumn) {
            const isColumnScrolled = isScrolledToBottom(scrollerColumn);
            splitNode = createIndicator('msg-split');
            listColumn.appendChild(splitNode);
            if (isColumnScrolled) scrollToBottom(scrollerColumn);
        }

        initIcons(unifiedNode);
        if (splitNode) initIcons(splitNode);
    };

    const updateMutedLogBadge = () => {
        const badge = document.getElementById('muted-count-badge');
        if (badge) badge.textContent = `${state.mutedLog.length} muted`;
    };

    const addMute = (username, keyword, action) => {
        const id = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).substr(2);
        state.config.mutes.push({ id, username: username || null, keyword: keyword || null, action, enabled: true });
        saveConfig();
        renderMuteList();
    };

    const removeMute = (id) => {
        state.config.mutes = state.config.mutes.filter(m => m.id !== id);
        saveConfig();
        renderMuteList();
    };

    const toggleMute = (id) => {
        const mute = state.config.mutes.find(m => m.id === id);
        if (mute) {
            mute.enabled = !mute.enabled;
            saveConfig();
        }
    };

    const toggleMuteIndicator = (enabled) => {
        state.config.showMuteIndicator = enabled;
        saveConfig();
    };

    const renderMuteList = () => {
        const list = document.getElementById('mute-rules-list');
        if (!list) return;
        list.innerHTML = '';
        if (state.config.mutes.length === 0) {
            list.innerHTML = '<div class="mute-empty">No mute rules yet</div>';
            return;
        }
        state.config.mutes.forEach(mute => {
            const row = document.createElement('div');
            row.className = 'mute-rule-row';
            const typeLabel = mute.username && mute.keyword ? 'user+keyword' : mute.username ? 'user' : 'keyword';
            const valueLabel = [mute.username, mute.keyword].filter(Boolean).join(': ');
            row.innerHTML = `
                <label class="switch-toggle mini">
                    <input type="checkbox" ${mute.enabled ? 'checked' : ''} data-mute-id="${mute.id}">
                    <span class="slider"></span>
                </label>
                <div class="mute-rule-info">
                    <span class="mute-rule-value">${valueLabel}</span>
                    <span class="mute-badge type">${typeLabel}</span>
                    <span class="mute-badge ${mute.action}">${mute.action}</span>
                </div>
                <button class="mute-rule-delete" data-mute-delete="${mute.id}"><i data-lucide="x"></i></button>
            `;
            list.appendChild(row);
        });
        initIcons(list);
    };

    const renderMutedLog = () => {
        const mutedList = document.getElementById('muted-messages-list');
        if (!mutedList) return;
        mutedList.innerHTML = '';
        if (state.mutedLog.length === 0) {
            mutedList.innerHTML = '<div class="mute-empty">No muted messages yet</div>';
            return;
        }
        state.mutedLog.forEach(entry => {
            const time = formatTimestamp(entry.timestamp);
            const div = document.createElement('div');
            div.className = 'muted-log-entry';
            div.innerHTML = `
                <div class="muted-log-meta">
                    <span class="muted-log-time">${time}</span>
                    <span class="muted-log-username" style="color: ${entry.msg.color}">${entry.msg.username}</span>
                    <span class="muted-log-rule">rule: ${entry.ruleLabel}</span>
                    <span class="muted-log-platform badge ${entry.msg.platform}">${entry.msg.platform}</span>
                </div>
                <div class="muted-log-text">${emoteManager.renderMessage(entry.msg.text, entry.msg.emotes || '')}</div>
            `;
            mutedList.appendChild(div);
        });
        initIcons(mutedList);
    };

    const clearMutedLog = () => {
        state.mutedLog = [];
        renderMutedLog();
        updateMutedLogBadge();
    };

    const setMutedView = () => {
        dom.unifiedContainer.classList.remove('active');
        dom.splitContainer.classList.remove('active');
        const mutedContainer = document.getElementById('muted-feed-container');
        if (mutedContainer) mutedContainer.classList.add('active');
        dom.btnViewUnified.classList.remove('active');
        dom.btnViewSplit.classList.remove('active');
        const logBtn = document.getElementById('toolbar-mute-log-toggle');
        if (logBtn) logBtn.classList.add('active');
        renderMutedLog();
    };

    const setNormalView = (mode) => {
        const mutedContainer = document.getElementById('muted-feed-container');
        if (mutedContainer) mutedContainer.classList.remove('active');
        const logBtn = document.getElementById('toolbar-mute-log-toggle');
        if (logBtn) logBtn.classList.remove('active');
        setLayoutMode(mode);
    };

    const renderUserMuteStatus = (username) => {
        const btn = document.getElementById('btn-user-mute');
        if (!btn) return;
        const existing = state.config.mutes.find(m => m.username && m.username.toLowerCase() === username.toLowerCase() && m.keyword === null);
        if (existing && existing.enabled) {
            btn.innerHTML = '<i data-lucide="x"></i> Unmute';
            btn.classList.add('muted');
        } else {
            btn.innerHTML = '<i data-lucide="filter"></i> Mute';
            btn.classList.remove('muted');
        }
        initIcons(btn);
    };

    const renderMessageDOM = (msg) => {
        const timestampStr = formatTimestamp(msg.timestamp);

        let platformIcon = 'assets/twitch-logo.svg';
        if (msg.platform === 'youtube') platformIcon = 'assets/yt-logo.svg';

        // Build badges HTML from tags
        let badgesHtml = '';
        let badgesRendered = new Set();
        if (msg.platform === 'twitch' && msg.badges) {
            for (const entry of msg.badges.split(',')) {
                const [name] = entry.split('/');
                if (badgesRendered.has(name)) continue;
                let b = badgeManager.getTwitchBadgeByKey(msg.roomId, entry, msg.subscriberMonths);
                if (!b && (name === 'subscriber' || name === 'founder')) {
                    b = badgeManager.getTwitchBadgeByKey(msg.roomId, 'subscriber/0', msg.subscriberMonths);
                }
                if (b) {
                    badgesHtml += `<img class="user-badge-img" src="${b.url}" title="${b.title}" alt="${b.title}" />`;
                    badgesRendered.add(name);
                }
            }
        }
        // Fallback to isMod/isSub flags if no badges from tags
        if (!badgesHtml) {
            if (msg.isMod) {
                const modBadge = badgeManager.getModBadge();
                if (modBadge) {
                    badgesHtml = `<img class="user-badge-img" src="${modBadge.url}" title="${modBadge.title}" alt="${modBadge.title}" />`;
                }
            } else if (msg.platform === 'twitch') {
                if (msg.isSub) {
                    const badge = badgeManager.getTwitchBadge(msg.roomId, msg.badges, msg.subscriberMonths);
                    badgesHtml = `<img class="user-badge-img" src="${(badge || BadgeManager.TWITCH_SUB_BADGE).url}" title="${(badge || BadgeManager.TWITCH_SUB_BADGE).title}" alt="${(badge || BadgeManager.TWITCH_SUB_BADGE).title}" />`;
                }
            } else if (msg.platform === 'youtube') {
                badgesHtml = youtubeMemberBadgeHtml(msg);
            }
        }

        // Setup Chat message node templates
        const createMsgNode = (targetIdPrefix) => {
            const row = document.createElement('div');
            row.className = `message-row platform-${msg.platform}`;
            row.id = `${targetIdPrefix}-${msg.id}`;
            row.dataset.msgId = msg.id;
            row.dataset.platform = msg.platform;
            row.dataset.timestamp = msg.timestamp.getTime();
            if (msg.userId) row.dataset.userId = msg.userId;

            if (msg.isSuperchat) {
                row.classList.add('is-superchat');
            }
            getHighlightClasses(msg).forEach(c => row.classList.add(c));

            // Check if it matches existing read marker status to retroactively apply read style
            if (state.config.readMarkerEnabled) {
                if (targetIdPrefix.includes('unified') && state.lastReadUnifiedId) {
                    const activeDivider = dom.unifiedMessagesList.querySelector('.read-marker-line');
                    if (activeDivider) {
                        const markerTime = parseInt(activeDivider.dataset.timestamp || '0');
                        if (msg.timestamp.getTime() <= markerTime) {
                            row.classList.add('read-marked');
                        }
                    }
                } else if (targetIdPrefix.includes('split') && state.lastReadSplitIds[msg.platform]) {
                    const colList = document.getElementById(`${msg.platform}-messages-list`);
                    if (colList) {
                        const activeDivider = colList.querySelector('.read-marker-line');
                        if (activeDivider) {
                            const markerTime = parseInt(activeDivider.dataset.timestamp || '0');
                            if (msg.timestamp.getTime() <= markerTime) {
                                row.classList.add('read-marked');
                            }
                        }
                    }
                }
            }

            // Build inner HTML elements
            const avatarUrl = msg.avatarUrl || PLACEHOLDER_GIF;
            const isPlaceholder = !msg.avatarUrl;
            const superchatBadge = msg.isSuperchat ? `<span class="superchat-amount">SuperChat ${msg.superchatAmount}</span>` : '';

            row.innerHTML = `
                <img src="${avatarUrl}" class="message-avatar ${isPlaceholder ? 'avatar-loading' : ''}" alt="Avatar"
                     onerror="this.onerror=null;this.src='${PLACEHOLDER_GIF}';this.classList.remove('avatar-loading')"/>
                <div class="message-content-wrapper">
                    <div class="message-meta">
                        <span class="message-timestamp">${timestampStr}</span>
                        <span class="platform-badge ${msg.platform}"><img class="platform-logo" src="${platformIcon}" alt="${msg.platform}" /></span>
                        ${badgesHtml}
                        <span class="message-username" style="color: ${msg.color}">${msg.username}</span>
                    </div>
                    <div class="message-text">
                        ${superchatBadge}${glowMentions(emoteManager.renderMessage(msg.text, msg.emotes || ''))}
                    </div>
                </div>
                <button class="tick-mark-action" title="Mark read up to here">
                    <i data-lucide="${state.config.tickStyle === 'heart' ? 'heart' : 'check'}"></i>
                </button>
            `;

            // Bind click handlers to tick button directly
            const tickBtn = row.querySelector('.tick-mark-action');
            tickBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                // Always glow this tick
                tickBtn.classList.add('marked');
                // Only move divider DOWN (to more recent), not up
                const currentId = targetIdPrefix.includes('unified') ? state.lastReadUnifiedId : state.lastReadSplitIds[msg.platform];
                if (currentId) {
                    const currentEl = document.getElementById(`${targetIdPrefix}-${currentId}`);
                    if (currentEl && parseInt(currentEl.dataset.timestamp || '0') >= msg.timestamp.getTime()) return;
                }
                applyReadMarker(msg.id, msg.platform, targetIdPrefix.includes('unified'));
            });

            // Bind username click to open user message history modal
            const usernameEl = row.querySelector('.message-username');
            if (usernameEl) {
                usernameEl.addEventListener('click', (e) => {
                    e.stopPropagation();
                    openUserModal(msg.username);
                });
            }

            return row;
        };

        // Render in Unified view
        const isUnifiedScrolledBottom = isScrolledToBottom(dom.unifiedScroller);
        const unifiedNode = createMsgNode('msg-unified');
        dom.unifiedMessagesList.appendChild(unifiedNode);

        if (isUnifiedScrolledBottom) {
            scrollToBottom(dom.unifiedScroller);
        }

        // Render in Split View Column
        const listColumn = document.getElementById(`${msg.platform}-messages-list`);
        const scrollerColumn = document.getElementById(`${msg.platform}-chat-scroller`);
        let splitNode = null;
        if (listColumn && scrollerColumn) {
            const isColumnScrolledBottom = isScrolledToBottom(scrollerColumn);
            splitNode = createMsgNode('msg-split');
            listColumn.appendChild(splitNode);

            if (isColumnScrolledBottom) {
                scrollToBottom(scrollerColumn);
            }
        }

        // Init icons only in new message nodes
        initIcons(unifiedNode);
        if (splitNode) initIcons(splitNode);
    };

    const addSystemMessage = (platform, text) => {
        const createSysNode = () => {
            const node = document.createElement('div');
            node.className = 'system-message';
            node.innerHTML = `<i data-lucide="info"></i> <span>${text}</span>`;
            return node;
        };

        dom.unifiedMessagesList.appendChild(createSysNode());
        scrollToBottom(dom.unifiedScroller);
        initIcons(dom.unifiedMessagesList.lastElementChild);

        const colList = document.getElementById(`${platform}-messages-list`);
        if (colList) {
            colList.appendChild(createSysNode());
            const colScroller = document.getElementById(`${platform}-chat-scroller`);
            if (colScroller) scrollToBottom(colScroller);
            initIcons(colList.lastElementChild);
        }
        initIcons(colList);
    };

    // 9. Read Marker / Tick Mark Mechanics
    const applyReadMarker = (msgId, platform, isUnifiedView) => {
        if (!state.config.readMarkerEnabled) return;

        if (isUnifiedView) {
            state.lastReadUnifiedId = msgId;
            const msgEl = document.getElementById(`msg-unified-${msgId}`);
            if (!msgEl) return;
            const targetTime = parseInt(msgEl.dataset.timestamp || '0');

            const oldLine = dom.unifiedMessagesList.querySelector('.read-marker-line');
            if (oldLine) oldLine.remove();

            const divider = document.createElement('div');
            divider.className = 'read-marker-line';
            divider.dataset.timestamp = targetTime;
            divider.innerHTML = `<span><i data-lucide="${state.config.tickStyle === 'heart' ? 'heart' : 'check'}"></i> Read Up To Here</span>`;
            msgEl.after(divider);
            initIcons(divider);

            const allMsgs = dom.unifiedMessagesList.querySelectorAll('.message-row');
            allMsgs.forEach(row => {
                const rowTime = parseInt(row.dataset.timestamp || '0');
                if (rowTime <= targetTime) {
                    row.classList.add('read-marked');
                } else {
                    row.classList.remove('read-marked');
                }
            });
        } else {
            state.lastReadSplitIds[platform] = msgId;
            const colList = document.getElementById(`${platform}-messages-list`);
            if (!colList) return;

            const msgEl = document.getElementById(`msg-split-${msgId}`);
            if (!msgEl) return;
            const targetTime = parseInt(msgEl.dataset.timestamp || '0');

            const oldLine = colList.querySelector('.read-marker-line');
            if (oldLine) oldLine.remove();

            const divider = document.createElement('div');
            divider.className = 'read-marker-line';
            divider.dataset.timestamp = targetTime;
            divider.innerHTML = `<span><i data-lucide="${state.config.tickStyle === 'heart' ? 'heart' : 'check'}"></i> Read Up To Here</span>`;
            msgEl.after(divider);
            initIcons(divider);

            const allMsgs = colList.querySelectorAll('.message-row');
            allMsgs.forEach(row => {
                const rowTime = parseInt(row.dataset.timestamp || '0');
                if (rowTime <= targetTime) {
                    row.classList.add('read-marked');
                } else {
                    row.classList.remove('read-marked');
                }
            });
        }

        updateScrollToReadVisibility();
    };

    const removeReadDividers = () => {
        state.lastReadUnifiedId = null;
        state.lastReadSplitIds = { twitch: null, youtube: null };

        const dividers = document.querySelectorAll('.read-marker-line');
        dividers.forEach(d => d.remove());

        const rows = document.querySelectorAll('.message-row');
        rows.forEach(r => r.classList.remove('read-marked'));
        updateScrollToReadVisibility();
    };

    const scrollToReadMarker = () => {
        const { list } = getActiveScrollerAndList();
        if (!list) return;
        const divider = list.querySelector('.read-marker-line');
        if (divider) {
            divider.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    };

    const updateScrollToReadVisibility = () => {
        const show = state.config.scrollToReadArrow !== false && state.config.readMarkerEnabled;
        if (!dom.toolbarScrollToRead) return;
        if (show) {
            dom.toolbarScrollToRead.classList.remove('hidden');
        } else {
            dom.toolbarScrollToRead.classList.add('hidden');
        }
        updateArrowDirection();
    };

    const getActiveScrollerAndList = () => {
        const isUnified = state.config.layoutMode === 'unified';
        if (isUnified) {
            return { scroller: dom.unifiedScroller, list: dom.unifiedMessagesList };
        }
        const ytTime = parseInt(dom.youtubeList?.lastElementChild?.dataset?.timestamp || '0');
        const twTime = parseInt(dom.twitchList?.lastElementChild?.dataset?.timestamp || '0');
        if (ytTime > twTime && dom.youtubeScroller && dom.youtubeList) {
            return { scroller: dom.youtubeScroller, list: dom.youtubeList };
        }
        return { scroller: dom.twitchScroller, list: dom.twitchList };
    };

    const updateArrowDirection = () => {
        const btn = dom.toolbarScrollToRead;
        if (!btn || btn.classList.contains('hidden')) return;

        const { scroller, list } = getActiveScrollerAndList();
        if (!scroller || !list) return;
        const divider = list.querySelector('.read-marker-line');
        if (!divider) {
            btn.classList.remove('has-marker');
            return;
        }
        btn.classList.add('has-marker');

        let markerTop = 0;
        let node = divider;
        while (node && node !== scroller) {
            markerTop += node.offsetTop;
            node = node.offsetParent;
        }
        const scrollCenter = scroller.scrollTop + scroller.clientHeight / 2;
        const direction = markerTop < scrollCenter ? 'up' : 'down';
        const newIcon = direction === 'up' ? 'chevrons-up' : 'chevrons-down';
        const currentIcon = btn.querySelector('svg') || btn.querySelector('i');
        if (!currentIcon) return;
        if (currentIcon.getAttribute('data-lucide') === newIcon) return;

        // Replace icon directly — no full-document lucide.createIcons()
        btn.innerHTML = `<i data-lucide="${newIcon}"></i>`;
        initIcons(btn);
    };

    // Re-draw dividers if they switch screen layouts
    const restoreReadDividerLocation = () => {
        // If unified layout is active
        if (state.config.layoutMode === 'unified') {
            if (state.lastReadUnifiedId) {
                const msgEl = document.getElementById(`msg-unified-${state.lastReadUnifiedId}`);
                if (msgEl) {
                    const targetTime = parseInt(msgEl.dataset.timestamp || '0');
                    const divider = document.createElement('div');
                    divider.className = 'read-marker-line';
                    divider.dataset.timestamp = targetTime;
                    divider.innerHTML = `<span><i data-lucide="${state.config.tickStyle === 'heart' ? 'heart' : 'check'}"></i> Read Up To Here</span>`;
                    msgEl.after(divider);
                }
            }
        } else {
            // Restore split lines for all platforms
            ['twitch', 'youtube'].forEach(plat => {
                const id = state.lastReadSplitIds[plat];
                if (id) {
                    const msgEl = document.getElementById(`msg-split-${id}`);
                    const colList = document.getElementById(`${plat}-messages-list`);
                    if (msgEl && colList) {
                        const targetTime = parseInt(msgEl.dataset.timestamp || '0');
                        const divider = document.createElement('div');
                        divider.className = 'read-marker-line';
                        divider.dataset.timestamp = targetTime;
                        divider.innerHTML = `<span><i data-lucide="${state.config.tickStyle === 'heart' ? 'heart' : 'check'}"></i> Read Up To Here</span>`;
                        msgEl.after(divider);
                    }
                }
            });
        }
        updateScrollToReadVisibility();
    };

    // 10. Scrolling Utilities
    function isScrolledToBottom(element) {
        if (!element) return true;
        // Allow a small offset (25px) for safety
        return element.scrollHeight - element.clientHeight <= element.scrollTop + 25;
    }

    function scrollToBottom(element) {
        if (!element) return;
        element.scrollTop = element.scrollHeight;
    }

    // User Message History Modal
    const openUserModal = (username) => {
        const msgs = state.messageLog.filter(m => m.username === username);
        dom.userModalUsername.textContent = username;
        dom.userModalUsername.style.color = msgs.length > 0 ? msgs[0].color : '';

        // Profile stats
        const latest = msgs.length > 0 ? msgs[msgs.length - 1] : null;
        if (dom.userModalAvatar) {
            const av = latest && latest.avatarUrl ? latest.avatarUrl : PLACEHOLDER_GIF;
            dom.userModalAvatar.src = av;
            dom.userModalAvatar.onerror = function () { this.onerror = null; this.src = PLACEHOLDER_GIF; };
        }
        if (dom.userModalStats) {
            const platforms = [...new Set(msgs.map(m => m.platform))];
            const firstSeen = msgs.length > 0 ? formatTimestamp(msgs[0].timestamp) : '—';
            const platformLabel = platforms.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(', ') || '—';
            dom.userModalStats.innerHTML = `
                <span class="user-stat"><i data-lucide="message-square"></i> ${msgs.length} message${msgs.length === 1 ? '' : 's'}</span>
                <span class="user-stat"><i data-lucide="radio"></i> ${platformLabel}</span>
                <span class="user-stat"><i data-lucide="clock"></i> First seen ${firstSeen}</span>
            `;
        }

        dom.userModalMessages.innerHTML = msgs.map(m => {
            const time = formatTimestamp(m.timestamp);
            return `<div class="user-modal-msg">
                <span class="msg-time">${time}</span>
                <div class="msg-text">${emoteManager.renderMessage(m.text, m.emotes || '')}</div>
            </div>`;
        }).join('');
        dom.userModalOverlay.classList.remove('hidden');
        dom.userModalMessages.scrollTop = dom.userModalMessages.scrollHeight;
        initIcons(dom.userModalMessages);
        if (dom.userModalStats) initIcons(dom.userModalStats);
        renderUserMuteStatus(username);
    };

    dom.userModalClose.addEventListener('click', () => {
        dom.userModalOverlay.classList.add('hidden');
    });
    dom.userModalOverlay.addEventListener('click', (e) => {
        if (e.target === dom.userModalOverlay) dom.userModalOverlay.classList.add('hidden');
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !dom.userModalOverlay.classList.contains('hidden')) {
            dom.userModalOverlay.classList.add('hidden');
        }
    });

    // 11. Event Listeners & Configuration updates

    // Titlebar Actions
    const updateZenToggleIcon = (isZen) => {
        // Remove existing icon elements (SVG or i)
        const existing = dom.btnZenToggle.querySelector('svg') || dom.btnZenToggle.querySelector('i');
        if (existing) existing.remove();
        // Create fresh <i> so lucide always handles it correctly
        const iconEl = document.createElement('i');
        iconEl.setAttribute('data-lucide', isZen ? 'layout-dashboard' : 'layout');
        dom.btnZenToggle.prepend(iconEl);
        dom.btnZenToggle.classList.toggle('zen-active', isZen);
        dom.btnZenToggle.title = isZen ? 'Exit Focus Mode (Show Setup)' : 'Enter Focus Mode (Hide Setup)';
        dom.btnZenToggle.setAttribute('aria-label', isZen ? 'Exit Focus Mode' : 'Enter Focus Mode');
        initIcons(dom.btnZenToggle);
    };

    dom.btnZenToggle.addEventListener('click', () => {
        const appContainer = document.querySelector('.app-container');
        const isZenMode = appContainer.classList.contains('zen-mode');
        const enabled = isZenMode; // true = show setup, false = zen/focus mode
        dom.btnZenToggle.classList.toggle('active', enabled);
        dom.btnZenToggle.classList.toggle('zen-active', !enabled);
        toggleFeaturesVisibility(enabled);
        updateZenToggleIcon(!enabled);
    });

    dom.btnMaximize.addEventListener('click', () => {
        window.electronAPI?.maximize?.() || (() => {
            if (!document.fullscreenElement) {
                document.documentElement.requestFullscreen().catch(err => console.error('Fullscreen failed:', err));
            } else {
                document.exitFullscreen();
            }
        })();
    });

    dom.btnMinimize.addEventListener('click', () => {
        window.electronAPI?.minimize?.();
    });

    dom.btnClose.addEventListener('click', () => {
        window.electronAPI?.close?.();
    });

    // Initialize zen toggle icon
    updateZenToggleIcon(document.querySelector('.app-container').classList.contains('zen-mode'));

    // Twitch Connection
    dom.btnConnectTwitch.addEventListener('click', () => {
        if (state.twitchStatus === 'active' || state.twitchStatus === 'connecting' || state.twitchStatus === 'reconnecting') {
            twitch.disconnect();
            handleTwitchStatusChange('offline');
            return;
        }
        const val = dom.twitchInput.value.trim();
        if (val) connectTwitchChannel(val);
    });
    dom.twitchInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            dom.btnConnectTwitch.click();
        }
    });

    // Twitch OAuth Toggle
    dom.toggleTwitchOauth.addEventListener('change', (e) => {
        const enabled = e.target.checked;
        toggleTwitchOauthFields(enabled);
        state.config.twitchOAuth.enabled = enabled;
        saveConfig();
        if (enabled) {
            twitch.setOAuthConfig({
                enabled: true,
                clientId: state.config.twitchOAuth.clientId,
                username: state.config.twitchOAuth.username,
                accessToken: dom.twitchAccessToken.value
            });
        } else {
            twitch.setOAuthConfig({
                enabled: false,
                clientId: state.config.twitchOAuth.clientId,
                username: state.config.twitchOAuth.username,
                accessToken: dom.twitchAccessToken.value
            });
        }
        updateTwitchOAuthStatusUI();
    });

    // Twitch OAuth field changes
    dom.twitchClientId.addEventListener('input', (e) => {
        state.config.twitchOAuth.clientId = e.target.value;
        saveConfig();
    });
    dom.twitchAccessToken.addEventListener('input', (e) => {
        state.config.twitchOAuth.accessToken = e.target.value;
        saveConfig();
    });

    // Twitch Get Token button - Device Code Grant Flow (one-click, default Client ID)
    const DEFAULT_TWITCH_CLIENT_ID = 'vc4oycdo02qrc1iuzxa22q4qpg0m0u';
    dom.btnGetTwitchToken.addEventListener('click', async () => {
        const clientId = dom.twitchClientId.value.trim() || DEFAULT_TWITCH_CLIENT_ID;

        dom.btnGetTwitchToken.innerHTML = '<i data-lucide="loader"></i> Starting...';
        dom.btnGetTwitchToken.disabled = true;
        initIcons(dom.btnGetTwitchToken);

        try {
            // Step 1: Request device code from Twitch
            console.log('[Twitch OAuth] Requesting device code for client_id:', clientId.substring(0, 6) + '...');
            const deviceResp = await fetch('https://id.twitch.tv/oauth2/device', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: clientId,
                    scope: 'chat:read chat:edit'
                })
            });

            if (!deviceResp.ok) {
                const err = await deviceResp.json().catch(() => ({}));
                console.error('[Twitch OAuth] Device code request FAILED:', deviceResp.status, err);
                throw new Error(err.message || `HTTP ${deviceResp.status}`);
            }

            const deviceData = await deviceResp.json();
            console.log('[Twitch OAuth] Device code received, expires in', Math.round(deviceData.expires_in / 60) + 'min');

            // Step 2: Show the premium glassmorphic auth modal
            const userCode = deviceData.user_code;
            const verifyUrl = deviceData.verification_uri;
            const expiresInSeconds = deviceData.expires_in;

            showAuthModal(userCode, expiresInSeconds);

            // Step 3: Poll for the token
            const interval = Math.max((deviceData.interval || 5) * 1000, 5000);
            const maxAttempts = Math.ceil(deviceData.expires_in / (interval / 1000));
            let attempt = 0;

            const pollForToken = async () => {
                while (attempt < maxAttempts) {
                    attempt++;
                    await new Promise(r => setTimeout(r, interval));

                    const tokenResp = await fetch('https://id.twitch.tv/oauth2/token', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: new URLSearchParams({
                            client_id: clientId,
                            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                            device_code: deviceData.device_code
                        })
                    });

                    const tokenData = await tokenResp.json();

                    if (tokenData.access_token) {
                        console.log('[Twitch OAuth] Token received! Fetching user info...');
                        // Success! Fetch username and token expiry from Helix
                        let username = '';
                        let tokenExpiry = null;
                        let tokenScopes = [];
                        let hasChatRead = true;
                        try {
                            const [userResp, validateResp] = await Promise.all([
                                fetch('https://api.twitch.tv/helix/users', {
                                    headers: {
                                        'Client-ID': clientId,
                                        'Authorization': `Bearer ${tokenData.access_token}`
                                    }
                                }),
                                fetch('https://id.twitch.tv/oauth2/validate', {
                                    headers: {
                                        'Authorization': `OAuth ${tokenData.access_token}`
                                    }
                                })
                            ]);
                            const userData = await userResp.json();
                            if (userData.data && userData.data.length > 0) {
                                username = userData.data[0].login;
                                const uid = userData.data[0].id;
                                const avatar = userData.data[0].profile_image_url || '';
                                if (uid) {
                                    twitch.profileImageCache.set(uid, avatar);
                                    state.config.twitchOAuth.userId = uid;
                                    state.config.twitchOAuth.avatarUrl = avatar;
                                }
                            } else {
                                // Retry Helix user fetch once after a brief delay (Helix API can be stale)
                                console.warn('[Twitch OAuth] Initial user fetch returned no data, retrying...');
                                try {
                                    await new Promise(r => setTimeout(r, 1000));
                                    const retryResp = await fetch('https://api.twitch.tv/helix/users', {
                                        headers: {
                                            'Client-ID': clientId,
                                            'Authorization': `Bearer ${tokenData.access_token}`
                                        }
                                    });
                                    const retryData = await retryResp.json();
                                    if (retryData.data && retryData.data.length > 0) {
                                        username = retryData.data[0].login;
                                    }
                                } catch (retryErr) {
                                    console.warn('[Twitch OAuth] Retry also failed:', retryErr);
                                }
                            }
                            const validateData = await validateResp.json();
                            if (validateData.expires_in) {
                                tokenExpiry = Date.now() + (validateData.expires_in * 1000);
                            }
                            if (validateData.scopes) {
                                tokenScopes = validateData.scopes;
                                hasChatRead = tokenScopes.includes('chat:read');
                            }
                        } catch (e) {
                            console.warn('[Twitch OAuth] Failed to fetch user info:', e);
                        }

                        console.log(`[Twitch OAuth] Config saved:`, { username, tokenExpiry: tokenExpiry ? new Date(tokenExpiry).toLocaleString() : 'unknown', scopes: tokenScopes });
                        dom.twitchAccessToken.value = tokenData.access_token;
                        dom.twitchClientId.value = clientId;
                        state.config.twitchOAuth.clientId = clientId;
                        state.config.twitchOAuth.accessToken = tokenData.access_token;
                        state.config.twitchOAuth.username = username;
                        state.config.twitchOAuth.tokenExpiry = tokenExpiry;
                        state.config.twitchOAuth.enabled = true;
                        dom.toggleTwitchOauth.checked = true;
                        toggleTwitchOauthFields(true);
                        saveConfig();
                        twitch.setOAuthConfig({
                            enabled: hasChatRead,
                            clientId: clientId,
                            username: username,
                            accessToken: tokenData.access_token
                        });
                        hideAuthModal();
                        updateTwitchOAuthStatusUI();
                        updateChatSendBarState();
                        // Reconnect Twitch if already on a channel so new OAuth token is used
                        if (state.config.twitchChannel && state.twitchStatus === 'active') {
                            twitch.disconnect();
                            twitch.connect(state.config.twitchChannel);
                        }
                        return;
                    }

                    if (tokenData.error === 'expired_token') {
                        console.warn('[Twitch OAuth] Device code expired');
                        hideAuthModal();
                        resetGetTokenBtn();
                        return;
                    }

                    if (tokenData.error === 'access_denied') {
                        console.warn('[Twitch OAuth] Authorization denied by user');
                        hideAuthModal();
                        resetGetTokenBtn();
                        return;
                    }
                // Otherwise 'authorization_pending' — keep polling
                }

            hideAuthModal();
            resetGetTokenBtn();
        };

            pollForToken();
            return; // Don't reset button yet — polling is in progress

        } catch (err) {
            console.error('[Twitch OAuth] Device auth failed:', err.message);
            alert(`Failed to start device auth: ${err.message}\n\nMake sure your Client ID is correct.`);
        }

        resetGetTokenBtn();
    });

    function resetGetTokenBtn() {
        dom.btnGetTwitchToken.innerHTML = '<i data-lucide="key"></i> Link Twitch Account';
        dom.btnGetTwitchToken.disabled = false;
        initIcons(dom.btnGetTwitchToken);
    }

    function updateYoutubeAccountStatus() {
        const oauth = state.config.youtubeOAuth || {};
        const accessToken = oauth.accessToken || (youtube && youtube.accessToken);
        const linked = !!accessToken;
        const expiry = oauth.tokenExpiry;
        const expired = expiry && Date.now() > expiry;
        if (dom.youtubeLinkedProfile && dom.youtubeUnlinkedActions) {
            if (linked) {
                dom.youtubeLinkedProfile.style.display = 'block';
                dom.youtubeUnlinkedActions.style.display = 'none';
                if (dom.youtubeLinkedUsername) {
                    const label = state.config.youtubeChannelHandle
                        || (state.config.youtubeChannelId ? `@${state.config.youtubeChannelId}` : 'Account');
                    dom.youtubeLinkedUsername.textContent = expired ? `${label} (token expired \u2014 relink)` : label;
                }
            } else {
                dom.youtubeLinkedProfile.style.display = 'none';
                dom.youtubeUnlinkedActions.style.display = 'block';
            }
        }
        if (dom.youtubeOauthWarning) {
            const needsRelink = oauth.enabled && (!accessToken || expired);
            dom.youtubeOauthWarning.style.display = needsRelink ? 'inline-flex' : 'none';
        }
    }

    function resetGetYoutubeTokenBtn() {
        if (!dom.btnGetYoutubeToken) return;
        dom.btnGetYoutubeToken.innerHTML = '<i data-lucide="key"></i> Link YouTube Account';
        dom.btnGetYoutubeToken.disabled = false;
        initIcons(dom.btnGetYoutubeToken);
    }

    // YouTube OAuth — Authorization Code flow with PKCE (same-origin loopback redirect).
    // The device-code flow is NOT usable here: Google rejects the youtube.force-ssl scope on
    // the device endpoint. Instead we redirect back to the app's own origin (root); the page
    // captures the result into localStorage and the running app polls it. This works in both
    // the launcher (Chatter.exe, fixed port 8890) and `npx serve -l 8890`, so the single
    // registered redirect URI is just http://localhost:8890. The authorizing Google account
    // must be a Test User on the OAuth consent screen (youtube.force-ssl is a restricted scope).

    let _ytOAuthState = '';
    let _ytOAuthVerifier = '';
    let _ytPollToken = 0;   // increments each attempt/unlink so stale poll loops self-cancel
    let _ytPopup = null;    // reference to the OAuth popup so we can close a lingering one

    // Cancel any in-flight OAuth attempt and clear its transient state so a fresh
    // link starts from a clean slate (fixes relink-in-same-session failures).
    const resetYoutubeOAuthFlow = () => {
        _ytPollToken++;
        _ytOAuthState = '';
        _ytOAuthVerifier = '';
        try { if (_ytPopup && !_ytPopup.closed) _ytPopup.close(); } catch (e) { /* ignore */ }
        _ytPopup = null;
        try { localStorage.removeItem(YT_OAUTH_STORAGE_KEY); } catch (e) { /* ignore */ }
    };

    const _ytPkceChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
    function _ytGenerateVerifier(len) {
        const arr = new Uint8Array(len);
        crypto.getRandomValues(arr);
        let s = '';
        for (let i = 0; i < len; i++) s += _ytPkceChars[arr[i] % _ytPkceChars.length];
        return s;
    }
    function _ytBase64UrlEncode(bytes) {
        let str = '';
        for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
        return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    async function _ytPkceChallenge(verifier) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
        return _ytBase64UrlEncode(new Uint8Array(digest));
    }

    async function _ytExchangeToken(code, clientId, clientSecret) {
        const body = {
            client_id: clientId,
            code: code,
            code_verifier: _ytOAuthVerifier,
            grant_type: 'authorization_code',
            redirect_uri: YT_OAUTH_REDIRECT
        };
        if (clientSecret) body.client_secret = clientSecret;
        const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(body)
        });
        const tokenData = await tokenResp.json();
        if (!tokenData.access_token) {
            throw new Error(tokenData.error_description || tokenData.error || 'No access token returned');
        }

        console.log('[YouTube OAuth] Token received!');
        state.config.youtubeOAuth.clientId = clientId;
        if (clientSecret) state.config.youtubeOAuth.clientSecret = clientSecret;
        state.config.youtubeOAuth.accessToken = tokenData.access_token;
        if (tokenData.refresh_token) state.config.youtubeOAuth.refreshToken = tokenData.refresh_token;
        if (tokenData.expires_in) state.config.youtubeOAuth.tokenExpiry = Date.now() + (tokenData.expires_in * 1000);
        state.config.youtubeOAuth.enabled = true;
        saveConfig();

        youtube.accessToken = tokenData.access_token;

        // Auto-detect the authenticated user's channel ID in the background so the
        // user never has to enter it manually.
        await detectYoutubeChannelId(tokenData.access_token);

        youtube.setConfig({
            apiKey: state.config.youtubeOAuth.apiKey,
            channelId: state.config.youtubeChannelId,
            accessToken: tokenData.access_token
        });

        hideAuthModal();
        updateChatSendBarState();
        updateYoutubeAccountStatus();

        if (state.config.youtubeChannelId && state.youtubeStatus === 'active') {
            youtube.disconnect();
            youtube.connect(state.config.youtubeChannelId);
        } else if (state.config.youtubeChannelId) {
            showToast('Press Connect to start sending messages.', { type: 'success', title: 'YouTube account linked' });
        } else {
            showToast('Account linked. Resolve your @handle to connect.', { type: 'success', title: 'YouTube account linked' });
        }
    }

    // Fetch the channel ID of the account that just authorized via OAuth.
    // Runs in the background; failures are non-fatal (handle resolution remains a fallback).
    async function detectYoutubeChannelId(accessToken) {
        if (!accessToken || state.config.youtubeChannelId) return;
        try {
            const params = new URLSearchParams({ part: 'id,snippet', mine: 'true' });
            const resp = await fetch(`https://www.googleapis.com/youtube/v3/channels?${params}`, {
                headers: { Authorization: `Bearer ${accessToken}` }
            });
            const data = await resp.json();
            if (resp.ok && data.items && data.items.length > 0) {
                state.config.youtubeChannelId = data.items[0].id;
                const handle = data.items[0].snippet?.customUrl;
                if (handle) state.config.youtubeChannelHandle = handle.startsWith('@') ? handle : '@' + handle;
                saveConfig();
                console.log('[YouTube OAuth] Channel ID auto-detected:', state.config.youtubeChannelId);
            }
        } catch (err) {
            console.warn('[YouTube OAuth] Channel ID auto-detect failed:', err.message);
        }
    }

    dom.btnGetYoutubeToken.addEventListener('click', async () => {
        const clientId = dom.youtubeClientId.value.trim();
        const clientSecret = dom.youtubeClientSecret ? dom.youtubeClientSecret.value.trim() : '';
        if (!clientId) {
            showToast('In Google Cloud Console, create a "Web application" OAuth client, enable YouTube Data API v3, add ' + YT_OAUTH_REDIRECT + ' as an Authorized Redirect URI, and add your Google account as a Test User.', { type: 'warning', title: 'YouTube OAuth Client ID required', duration: 8000 });
            return;
        }
        if (!clientSecret) {
            showToast('Web application clients require the client secret (found next to the Client ID in Google Cloud Console) to exchange the authorization code for a token.', { type: 'warning', title: 'YouTube OAuth Client Secret required', duration: 8000 });
            return;
        }

        dom.btnGetYoutubeToken.innerHTML = '<i data-lucide="loader"></i> Starting...';
        dom.btnGetYoutubeToken.disabled = true;
        initIcons(dom.btnGetYoutubeToken);

        try {
            // Cancel any previous attempt (stale poll loop, lingering popup, old
            // verifier/state, leftover localStorage) so this run is fully isolated.
            resetYoutubeOAuthFlow();
            const myPollToken = _ytPollToken;

            _ytOAuthVerifier = _ytGenerateVerifier(64);
            const challenge = await _ytPkceChallenge(_ytOAuthVerifier);
            _ytOAuthState = _ytGenerateVerifier(32);

            const params = new URLSearchParams({
                client_id: clientId,
                redirect_uri: YT_OAUTH_REDIRECT,
                response_type: 'code',
                scope: 'https://www.googleapis.com/auth/youtube.force-ssl',
                state: _ytOAuthState,
                code_challenge: challenge,
                code_challenge_method: 'S256'
            });
            const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString();

            showAuthModal('—', 600, {
                title: 'YouTube Authorization',
                instructions: 'Authorize Chatter in your browser (a new tab opened). Return here when done.',
                activateUrl: authUrl,
                openLabel: 'Open YouTube Authorization',
                hideCode: true
            });

            _ytPopup = null; // Not used — auth URL opens in the user's default browser
            openLoginUrl(authUrl);

                    // Poll for the OAuth result (server capture for the default-browser flow,
                    // or same-origin localStorage for the embedded-popup flow).
                    let attempts = 0;
                    const maxAttempts = 180; // ~6 minutes
                    const poll = async () => {
                        while (attempts < maxAttempts) {
                            attempts++;
                            await new Promise(r => setTimeout(r, 2000));

                            // A newer attempt (or an unlink) superseded this poll — stop silently.
                            if (myPollToken !== _ytPollToken) return;

                            const data = await readYtOAuthResult();
                            if (!data) continue;

                    if (data.error) {
                        hideAuthModal();
                        alert('YouTube authorization failed: ' + data.error);
                        resetGetYoutubeTokenBtn();
                        return;
                    }
                    if (data.code) {
                        if (data.state !== _ytOAuthState) {
                            hideAuthModal();
                            alert('YouTube authorization state mismatch. Please try again.');
                            resetGetYoutubeTokenBtn();
                            return;
                        }
                        try {
                            await _ytExchangeToken(data.code, clientId, clientSecret);
                        } catch (ex) {
                            hideAuthModal();
                            alert('YouTube token exchange failed: ' + ex.message);
                        }
                        resetGetYoutubeTokenBtn();
                        return;
                    }
                }
                hideAuthModal();
                alert('YouTube authorization timed out. Please try again.');
                resetGetYoutubeTokenBtn();
            };
            poll();
            return; // Don't reset button yet — polling is in progress
        } catch (err) {
            console.error('[YouTube OAuth] Auth failed:', err.message);
            alert(`Failed to start YouTube auth: ${err.message}`);
        }

        resetGetYoutubeTokenBtn();
    });


    let _authTimerInterval = null;

    function showAuthModal(code, expiresInSec, opts = {}) {
        if (!dom.oauthModalOverlay || !dom.authCodeDisplay) return;
        const {
            title = 'Twitch Authorization',
            instructions = 'Please authorize Chatter to read chat and fetch profile pictures:',
            activateUrl = 'https://twitch.tv/activate',
            openLabel = 'Open Twitch Activation',
            hideCode = false
        } = opts;
        if (dom.authModalTitle) dom.authModalTitle.textContent = title;
        if (dom.authInstructions) dom.authInstructions.textContent = instructions;
        if (dom.authActivateLink) dom.authActivateLink.href = activateUrl;
        if (dom.authOpenLabel) dom.authOpenLabel.textContent = openLabel;
        if (dom.btnOpenActivateUrl) dom.btnOpenActivateUrl.href = activateUrl;
        if (dom.authCodeBox) dom.authCodeBox.style.display = hideCode ? 'none' : 'flex';
        dom.authCodeDisplay.textContent = code;
        dom.oauthModalOverlay.classList.remove('hidden');
        
        // Countdown timer
        let remaining = expiresInSec;
        if (_authTimerInterval) clearInterval(_authTimerInterval);
        const updateTimer = () => {
            if (!dom.authTimer) return;
            const m = Math.floor(remaining / 60);
            const s = remaining % 60;
            dom.authTimer.textContent = `${m}:${String(s).padStart(2, '0')}`;
            if (remaining <= 0) clearInterval(_authTimerInterval);
            remaining--;
        };
        updateTimer();
        _authTimerInterval = setInterval(updateTimer, 1000);
    }

    function hideAuthModal() {
        if (!dom.oauthModalOverlay) return;
        dom.oauthModalOverlay.classList.add('hidden');
        if (_authTimerInterval) { clearInterval(_authTimerInterval); _authTimerInterval = null; }
    }

    function showAuthBanner(code, url, expiresIn) {
        // Legacy fallback — now uses modal instead
        showAuthModal(code, expiresIn * 60);
    }

    function hideAuthBanner() {
        hideAuthModal();
        const banner = document.getElementById('twitch-auth-banner');
        if (banner) banner.remove();
    }

    if (dom.btnCopyAuthCode) {
        dom.btnCopyAuthCode.addEventListener('click', () => {
            const code = dom.authCodeDisplay?.textContent?.trim();
            if (!code || code === '---- ----') return;
            navigator.clipboard.writeText(code).then(() => {
                dom.btnCopyAuthCode.innerHTML = '<i data-lucide="check"></i> Copied!';
                initIcons(dom.btnCopyAuthCode);
                setTimeout(() => {
                    dom.btnCopyAuthCode.innerHTML = '<i data-lucide="copy"></i> Copy';
                    initIcons(dom.btnCopyAuthCode);
                }, 2000);
            });
        });
    }

    // Open the Twitch activation page in the user's default browser instead of navigating
    // the embedded WebView2.
    if (dom.authActivateLink) {
        dom.authActivateLink.addEventListener('click', (e) => {
            e.preventDefault();
            if (dom.authActivateLink.href && dom.authActivateLink.href !== '#') {
                openLoginUrl(dom.authActivateLink.href);
            }
        });
    }
    if (dom.btnOpenActivateUrl) {
        dom.btnOpenActivateUrl.addEventListener('click', (e) => {
            e.preventDefault();
            if (dom.btnOpenActivateUrl.href && dom.btnOpenActivateUrl.href !== '#') {
                openLoginUrl(dom.btnOpenActivateUrl.href);
            }
        });
    }
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && dom.oauthModalOverlay && !dom.oauthModalOverlay.classList.contains('hidden')) {
            hideAuthModal();
        }
    });

    dom.btnTestTwitchOauth.addEventListener('click', async () => {
        const clientId = dom.twitchClientId.value.trim() || DEFAULT_TWITCH_CLIENT_ID;
        const accessToken = dom.twitchAccessToken.value.trim();
        if (!accessToken) {
            showToast('Please enter an Access Token (or use "Link Twitch Account" to get one).', { type: 'warning' });
            return;
        }
        console.log('[Twitch OAuth] Testing connection...', {
            clientId: clientId.substring(0, 6) + '...',
            tokenLength: accessToken.length,
            username: state.config.twitchOAuth.username || 'unknown'
        });

        dom.btnTestTwitchOauth.innerHTML = '<i data-lucide="loader"></i> Testing...';
        dom.btnTestTwitchOauth.disabled = true;
        initIcons(dom.btnTestTwitchOauth);

        // Step 1: Validate token via Helix API and resolve username
        let username = state.config.twitchOAuth.username || '';
        let helixOk = false;
        try {
            const userResp = await fetch('https://api.twitch.tv/helix/users', {
                headers: {
                    'Client-ID': clientId,
                    'Authorization': `Bearer ${accessToken}`
                }
            });
            if (userResp.ok) {
                const userData = await userResp.json();
                if (userData.data && userData.data.length > 0) {
                    username = userData.data[0].login;
                    helixOk = true;
                }
            } else {
                const errText = await userResp.text().catch(() => '');
                console.error(`[Twitch OAuth] Helix API returned ${userResp.status}: ${errText}`);
            }
        } catch (e) {
            console.warn('[Twitch OAuth] Failed to fetch user info:', e);
        }

        if (!helixOk) {
            console.error('[Twitch OAuth] Token invalid or Helix API unreachable');
            alert(`OAuth test failed: Invalid access token (Helix API rejected it). Re-link your Twitch account.`);
            dom.btnTestTwitchOauth.innerHTML = '<i data-lucide="check-circle"></i> Test OAuth';
            dom.btnTestTwitchOauth.disabled = false;
            initIcons(dom.btnTestTwitchOauth);
            return;
        }

        // Step 2: Save resolved username and config
        state.config.twitchOAuth.clientId = clientId;
        state.config.twitchOAuth.accessToken = accessToken;
        state.config.twitchOAuth.username = username;
        saveConfig();
        twitch.setOAuthConfig({ enabled: true, clientId, username, accessToken });

        if (twitch.reconnectTimeout) {
            clearTimeout(twitch.reconnectTimeout);
            twitch.reconnectTimeout = null;
        }

        // Step 3: Test IRC connection with the correct username
        const result = await twitch.testConnection();
        console.log('[Twitch OAuth] IRC test result:', result);

        if (result.success) {
            showToast(`Logged in as: ${username}`, { type: 'success', title: 'OAuth connection successful' });
        } else {
            alert(`OAuth test failed: ${result.message}. Falling back to anonymous mode.`);
            twitch.setOAuthConfig({ enabled: false, clientId, accessToken, username });
            state.config.twitchOAuth.enabled = false;
            saveConfig();
            dom.toggleTwitchOauth.checked = false;
            toggleTwitchOauthFields(false);
        }

        dom.btnTestTwitchOauth.innerHTML = '<i data-lucide="check-circle"></i> Test OAuth';
        dom.btnTestTwitchOauth.disabled = false;
        initIcons(dom.btnTestTwitchOauth);
    });

    // OAuth Modal Close button
    if (dom.oauthModalCloseBtn) {
        dom.oauthModalCloseBtn.addEventListener('click', () => {
            hideAuthModal();
            resetGetTokenBtn();
        });
    }

    // Close modal by clicking overlay backdrop
    if (dom.oauthModalOverlay) {
        dom.oauthModalOverlay.addEventListener('click', (e) => {
            if (e.target === dom.oauthModalOverlay) {
                hideAuthModal();
                resetGetTokenBtn();
            }
        });
    }

    // Unlink Twitch Account
    if (dom.btnUnlinkTwitch) {
        dom.btnUnlinkTwitch.addEventListener('click', () => {
            // Keep OAuth enabled + the section open so the user can immediately relink.
            // A warning icon (driven by updateTwitchOAuthStatusUI) flags that it's
            // unusable until relinked instead of silently collapsing the panel.
            state.config.twitchOAuth.accessToken = '';
            state.config.twitchOAuth.username = '';
            state.config.twitchOAuth.tokenExpiry = null;
            dom.twitchAccessToken.value = '';
            saveConfig();
            twitch.setOAuthConfig({ enabled: true, clientId: '', username: '', accessToken: '' });
            updateTwitchOAuthStatusUI();
            updateChatSendBarState();
            hideAuthModal();
            resetGetTokenBtn();
        });
    }

    if (dom.btnUnlinkYoutube) {
        dom.btnUnlinkYoutube.addEventListener('click', () => {
            resetYoutubeOAuthFlow();
            state.config.youtubeOAuth.accessToken = '';
            state.config.youtubeOAuth.refreshToken = '';
            state.config.youtubeOAuth.tokenExpiry = null;
            youtube.accessToken = '';
            youtube.setConfig({
                apiKey: state.config.youtubeOAuth.apiKey,
                channelId: state.config.youtubeChannelId,
                accessToken: ''
            });
            saveConfig();
            updateYoutubeAccountStatus();
            updateChatSendBarState();
            hideAuthModal();
            resetGetYoutubeTokenBtn();
        });
    }

    // Reveal/hide protected fields via the eye toggle
    document.querySelectorAll('.password-reveal').forEach((btn) => {
        btn.addEventListener('click', () => {
            const input = document.getElementById(btn.dataset.target);
            if (!input) return;
            const show = input.type === 'password';
            input.type = show ? 'text' : 'password';
            btn.innerHTML = `<i data-lucide="${show ? 'eye-off' : 'eye'}"></i>`;
            btn.title = show ? 'Hide' : 'Show';
            initIcons(btn);
        });
    });

    // YouTube OAuth Toggle
    dom.toggleYoutubeOauth.addEventListener('change', (e) => {
        const enabled = e.target.checked;
        toggleYoutubeOauthFields(enabled);
        state.config.youtubeOAuth.enabled = enabled;
        saveConfig();
        if (enabled && dom.youtubeApiKey.value) {
            youtube.setConfig({
                apiKey: dom.youtubeApiKey.value,
                channelId: state.config.youtubeChannelId,
                accessToken: state.config.youtubeOAuth.accessToken || ''
            });
        }
        updateYoutubeAccountStatus();
    });

    // YouTube Connect Button
    dom.btnConnectYoutube.addEventListener('click', () => {
        if (state.youtubeStatus === 'active' || state.youtubeStatus === 'connecting') {
            youtube.disconnect();
            return;
        }
        const apiKey = dom.youtubeApiKey.value.trim();
        if (!apiKey) {
            showToast('Please enter a YouTube API Key.', { type: 'warning' });
            return;
        }
        let channelId = state.config.youtubeChannelId;
        if (!channelId) {
            showToast('Link your YouTube account (or resolve your @handle) first.', { type: 'warning' });
            return;
        }
        state.config.youtubeChannelId = channelId;
        state.config.youtubeOAuth.apiKey = apiKey;
        state.config.youtubeOAuth.enabled = true;
        dom.toggleYoutubeOauth.checked = true;
        toggleYoutubeOauthFields(true);
        saveConfig();
        connectYoutubeChannel(channelId);
    });

    // YouTube OAuth field changes
    dom.youtubeClientId.addEventListener('input', (e) => {
        state.config.youtubeOAuth.clientId = e.target.value;
        saveConfig();
    });
    if (dom.youtubeClientSecret) {
        dom.youtubeClientSecret.addEventListener('input', (e) => {
            state.config.youtubeOAuth.clientSecret = e.target.value;
            saveConfig();
        });
    }
    if (dom.btnCopyRedirect) {
        dom.btnCopyRedirect.addEventListener('click', () => {
            const uri = YT_OAUTH_REDIRECT;
            navigator.clipboard.writeText(uri).then(() => {
                dom.btnCopyRedirect.textContent = 'Copied!';
                setTimeout(() => { if (dom.btnCopyRedirect) dom.btnCopyRedirect.textContent = 'Copy'; }, 1500);
            }).catch(() => {
                dom.btnCopyRedirect.textContent = 'Copy failed';
                setTimeout(() => { if (dom.btnCopyRedirect) dom.btnCopyRedirect.textContent = 'Copy'; }, 1500);
            });
        });
    }
    dom.youtubeApiKey.addEventListener('input', (e) => {
        state.config.youtubeOAuth.apiKey = e.target.value;
        saveConfig();
    });

    if (dom.youtubeChannelHandle) {
        dom.youtubeChannelHandle.addEventListener('input', (e) => {
            state.config.youtubeChannelHandle = e.target.value.trim();
            saveConfig();
        });
    }

    async function resolveYoutubeHandle() {
        const btn = dom.btnResolveYoutubeHandle;
        const hint = dom.youtubeHandleHint;
        let handle = (dom.youtubeChannelHandle.value || '').trim();
        if (!handle) {
            if (hint) hint.textContent = 'Enter a channel @handle first.';
            return;
        }
        if (handle[0] === '@') handle = handle.slice(1);

        const apiKey = (dom.youtubeApiKey.value || '').trim();
        if (!apiKey) {
            if (hint) hint.textContent = 'An API Key is required (see Advanced OAuth Settings) to look up the handle.';
            return;
        }

        if (btn) { btn.disabled = true; btn.innerHTML = '<i data-lucide="loader"></i>'; initIcons(btn); }
        if (hint) hint.textContent = 'Looking up channel ID\u2026';

        try {
            const params = new URLSearchParams({ part: 'id,snippet', forHandle: '@' + handle, key: apiKey });
            const resp = await fetch(`https://www.googleapis.com/youtube/v3/channels?${params}`);
            const data = await resp.json();
            if (!resp.ok) {
                if (hint) hint.textContent = 'Lookup failed: ' + (data.error?.message || resp.status);
                return;
            }
            if (data.items && data.items.length > 0) {
                const channelId = data.items[0].id;
                const title = data.items[0].snippet?.title || '';
                state.config.youtubeChannelId = channelId;
                state.config.youtubeChannelHandle = '@' + handle;
                saveConfig();
                if (hint) hint.textContent = `Found: ${title || channelId} \u2014 Channel ID filled in.`;
            } else {
                if (hint) hint.textContent = 'No channel found for that handle.';
            }
        } catch (err) {
            if (hint) hint.textContent = 'Lookup error: ' + err.message;
        } finally {
            if (btn) { btn.disabled = false; btn.innerHTML = '<i data-lucide="search"></i>'; initIcons(btn); }
        }
    }

    if (dom.btnResolveYoutubeHandle) {
        dom.btnResolveYoutubeHandle.addEventListener('click', resolveYoutubeHandle);
    }
    if (dom.youtubeChannelHandle) {
        dom.youtubeChannelHandle.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); resolveYoutubeHandle(); }
        });
    }

    dom.btnTestYoutubeOauth.addEventListener('click', async () => {
        const apiKey = dom.youtubeApiKey.value.trim();
        if (!apiKey) {
            showToast('Please enter an API Key.', { type: 'warning' });
            return;
        }
        state.config.youtubeOAuth.apiKey = apiKey;
        saveConfig();
        
        dom.btnTestYoutubeOauth.innerHTML = '<i data-lucide="loader"></i> Testing...';
        dom.btnTestYoutubeOauth.disabled = true;
        initIcons(dom.btnTestYoutubeOauth);
        
        youtube.setConfig({ apiKey, channelId: 'UC_x5XG1OV2P6uZZ5FSM9Ttw' });
        const result = await youtube.testConnection();
        
        if (result.success) {
            showToast('YouTube API Key is valid!', { type: 'success' });
        } else {
            alert(`API Key test failed: ${result.message}`);
        }
        
        dom.btnTestYoutubeOauth.innerHTML = '<i data-lucide="check-circle"></i> Test OAuth';
        dom.btnTestYoutubeOauth.disabled = false;
        initIcons(dom.btnTestYoutubeOauth);
    });

    // Layout Selectors
    dom.btnViewUnified.addEventListener('click', () => setNormalView('unified'));
    dom.btnViewSplit.addEventListener('click', () => setNormalView('split'));

    // Read Markers settings
    dom.toggleReadMarker.addEventListener('change', (e) => {
        toggleReadMarkerSystem(e.target.checked);
    });
    dom.btnClearReadMarker.addEventListener('click', () => {
        StorageManager.createBackup('pre-clear-read-markers');
        removeReadDividers();
    });

    // Scroll-to-Read toggle
    dom.toggleScrollToRead.addEventListener('change', (e) => {
        state.config.scrollToReadArrow = e.target.checked;
        saveConfig();
        updateScrollToReadVisibility();
    });

    // Tick Style selector
    dom.selectTickStyle.addEventListener('change', (e) => {
        state.config.tickStyle = e.target.value;
        saveConfig();
        applyTickStyle();
    });

    // Toolbar scroll-to-read arrow
    dom.toolbarScrollToRead.addEventListener('click', () => scrollToReadMarker());

    // Throttled arrow direction update on scroll
    let arrowRafId = null;
    const throttledArrowDirection = () => {
        if (arrowRafId) return;
        arrowRafId = requestAnimationFrame(() => {
            updateArrowDirection();
            arrowRafId = null;
        });
    };
    dom.unifiedScroller.addEventListener('scroll', throttledArrowDirection);
    dom.twitchScroller?.addEventListener('scroll', throttledArrowDirection);
    dom.youtubeScroller?.addEventListener('scroll', throttledArrowDirection);

    // Toolbar search
    dom.toolbarSearchToggle.addEventListener('click', () => {
        const input = dom.toolbarSearchInput;
        const isHidden = input.classList.contains('hidden');
        if (isHidden) {
            input.classList.remove('hidden');
            input.focus();
        } else {
            input.classList.add('hidden');
            input.value = '';
            clearSearchHighlights();
        }
    });

    let searchDebounceTimer = null;
    dom.toolbarSearchInput.addEventListener('input', (e) => {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => {
            const query = e.target.value.trim().toLowerCase();
            if (!query) {
                clearSearchHighlights();
                return;
            }
            document.querySelectorAll('.message-row').forEach(row => {
                const text = row.textContent.toLowerCase();
                if (text.includes(query)) {
                    row.classList.add('search-highlight');
                } else {
                    row.classList.remove('search-highlight');
                }
            });
        }, 250);
    });

    const clearSearchHighlights = () => {
        document.querySelectorAll('.message-row.search-highlight').forEach(row => {
            row.classList.remove('search-highlight');
        });
    };

    // Mute panel toggle
    dom.toolbarMuteToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const panel = dom.mutePanel;
        const isHidden = panel.classList.contains('hidden');
        if (isHidden) {
            panel.classList.remove('hidden');
            renderMuteList();
        } else {
            panel.classList.add('hidden');
        }
    });

    dom.mutePanelClose.addEventListener('click', () => {
        dom.mutePanel.classList.add('hidden');
    });

    // Close mute panel when clicking outside
    document.addEventListener('click', (e) => {
        if (!dom.mutePanel.classList.contains('hidden') && 
            !dom.mutePanel.contains(e.target) && 
            !dom.toolbarMuteToggle.contains(e.target)) {
            dom.mutePanel.classList.add('hidden');
        }
    });

    // Add mute rule
    dom.btnAddMute.addEventListener('click', () => {
        const username = dom.muteUsernameInput.value.trim();
        const keyword = dom.muteKeywordInput.value.trim();
        const action = dom.muteActionSelect.value;
        if (!username && !keyword) {
            showToast('Please enter a username or keyword.', { type: 'warning' });
            return;
        }
        addMute(username, keyword, action);
        dom.muteUsernameInput.value = '';
        dom.muteKeywordInput.value = '';
    });

    // Enter key to add mute
    dom.muteKeywordInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') dom.btnAddMute.click();
    });
    dom.muteUsernameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') dom.btnAddMute.click();
    });

    // Mute rules list event delegation
    dom.muteRulesList.addEventListener('change', (e) => {
        if (e.target.dataset.muteId) {
            toggleMute(e.target.dataset.muteId);
        }
    });
    dom.muteRulesList.addEventListener('click', (e) => {
        const deleteBtn = e.target.closest('[data-mute-delete]');
        if (deleteBtn) {
            removeMute(deleteBtn.dataset.muteDelete);
        }
    });

    // Mute indicator toggle
    dom.toggleMuteIndicator.addEventListener('change', (e) => {
        toggleMuteIndicator(e.target.checked);
    });

    // Muted log toggle
    dom.toolbarMuteLogToggle.addEventListener('click', () => {
        const mutedContainer = dom.mutedFeedContainer;
        const isActive = mutedContainer.classList.contains('active');
        if (isActive) {
            setNormalView(state.config.layoutMode || 'unified');
        } else {
            setMutedView();
        }
    });

    // Clear muted log
    dom.btnClearMutedLog.addEventListener('click', clearMutedLog);

    // Mute info note link to open muted log
    document.addEventListener('click', (e) => {
        if (e.target.id === 'mute-info-open-log') {
            e.preventDefault();
            dom.mutePanel.classList.add('hidden');
            setMutedView();
        }
    });

    // User modal mute button
    const btnUserMute = document.getElementById('btn-user-mute');
    if (btnUserMute) {
        btnUserMute.addEventListener('click', () => {
            const username = dom.userModalUsername.textContent;
            if (!username) return;
            const existing = state.config.mutes.find(m => m.username && m.username.toLowerCase() === username.toLowerCase() && m.keyword === null);
            if (existing) {
                existing.enabled = !existing.enabled;
                saveConfig();
            } else {
                addMute(username, null, 'hide');
            }
            renderUserMuteStatus(username);
        });
    }

    // User modal keyword mute input
    const userMuteKeywordInput = document.getElementById('user-mute-keyword-input');
    const btnUserMuteKeyword = document.getElementById('btn-user-mute-keyword');
    if (btnUserMuteKeyword && userMuteKeywordInput) {
        btnUserMuteKeyword.addEventListener('click', () => {
            const username = dom.userModalUsername.textContent;
            const keyword = userMuteKeywordInput.value.trim();
            if (!username || !keyword) return;
            addMute(username, keyword, 'hide');
            userMuteKeywordInput.value = '';
            renderUserMuteStatus(username);
        });
        userMuteKeywordInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') btnUserMuteKeyword.click();
        });
    }

    // Font Sizing configuration
    dom.rangeFontSize.addEventListener('input', (e) => {
        const val = parseInt(e.target.value);
        dom.fontSizeVal.textContent = `${val}px`;
        state.config.fontSize = val;
        saveConfig();
        document.documentElement.style.setProperty('--font-size-base', `${val}px`);
    });

    dom.selectChatDensity.addEventListener('change', (e) => {
        setChatDensity(e.target.value);
    });

    // Emote size configuration
    dom.rangeEmoteSize.addEventListener('input', (e) => {
        const val = parseFloat(e.target.value);
        dom.emoteSizeVal.textContent = `${val}em`;
        state.config.emoteSize = val;
        saveConfig();
        emoteManager.setEmoteSize(val);
        // Update all existing emotes in the DOM
        document.querySelectorAll('.chat-emote').forEach(img => {
            img.style.height = `${val}em`;
        });
    });

    // Font family
    if (dom.selectFontFamily) {
        dom.selectFontFamily.addEventListener('change', (e) => {
            state.config.fontFamily = e.target.value;
            saveConfig();
            applyFontFamily(e.target.value);
        });
    }

    // Line height
    if (dom.rangeLineHeight) {
        dom.rangeLineHeight.addEventListener('input', (e) => {
            const val = parseFloat(e.target.value);
            dom.lineHeightVal.textContent = `${val}`;
            state.config.lineHeight = val;
            saveConfig();
            document.documentElement.style.setProperty('--msg-line-height', `${val}`);
        });
    }

    // Badge size
    if (dom.rangeBadgeSize) {
        dom.rangeBadgeSize.addEventListener('input', (e) => {
            const val = parseInt(e.target.value);
            dom.badgeSizeVal.textContent = `${val}px`;
            state.config.badgeSize = val;
            saveConfig();
            document.documentElement.style.setProperty('--badge-size', `${val}px`);
        });
    }

    // Timestamp format
    if (dom.selectTimeFormat) {
        dom.selectTimeFormat.addEventListener('change', (e) => {
            state.config.timeFormat = e.target.value;
            saveConfig();
        });
    }

    // Show seconds
    if (dom.toggleShowSeconds) {
        dom.toggleShowSeconds.addEventListener('change', (e) => {
            state.config.showSeconds = e.target.checked;
            saveConfig();
        });
    }

    // Row style
    if (dom.selectRowStyle) {
        dom.selectRowStyle.addEventListener('change', (e) => {
            state.config.rowStyle = e.target.value;
            saveConfig();
            applyRowStyle(e.target.value);
        });
    }

    // Max messages
    if (dom.rangeMaxMessages) {
        dom.rangeMaxMessages.addEventListener('input', (e) => {
            const val = parseInt(e.target.value);
            dom.maxMessagesVal.textContent = `${val}`;
            state.config.maxMessages = val;
            saveConfig();
        });
    }

    // Highlight keywords
    if (dom.inputHighlightKeywords) {
        dom.inputHighlightKeywords.addEventListener('input', (e) => {
            state.config.highlightKeywords = e.target.value;
            saveConfig();
        });
    }

    // Highlight @mentions
    if (dom.toggleHighlightMention) {
        dom.toggleHighlightMention.addEventListener('change', (e) => {
            state.config.highlightMention = e.target.checked;
            saveConfig();
        });
    }

    // Show timestamps toggle
    dom.toggleShowTimestamps.addEventListener('change', (e) => {
        state.config.showTimestamps = e.target.checked;
        saveConfig();
        document.documentElement.classList.toggle('hide-timestamps', !e.target.checked);
    });

    // Show platform badge toggle
    dom.toggleShowPlatformBadge.addEventListener('change', (e) => {
        state.config.showPlatformBadge = e.target.checked;
        saveConfig();
        document.documentElement.classList.toggle('hide-platform-badge', !e.target.checked);
    });

    // Show avatars toggle
    dom.toggleShowAvatars.addEventListener('change', (e) => {
        state.config.showAvatars = e.target.checked;
        saveConfig();
        document.documentElement.classList.toggle('hide-avatars', !e.target.checked);
    });

    // Show user badges toggle
    dom.toggleShowUserBadges.addEventListener('change', (e) => {
        state.config.showUserBadges = e.target.checked;
        saveConfig();
        document.documentElement.classList.toggle('hide-user-badges', !e.target.checked);
    });

    // Animation speed
    dom.selectAnimSpeed.addEventListener('change', (e) => {
        state.config.animSpeed = e.target.value;
        saveConfig();
        document.documentElement.classList.remove('anim-speed-none', 'anim-speed-reduced');
        if (e.target.value !== 'normal') {
            document.documentElement.classList.add(`anim-speed-${e.target.value}`);
        }
    });

    // Accent color picker
    dom.inputAccentColor.addEventListener('input', (e) => {
        state.config.accentColor = e.target.value;
        saveConfig();
        applyAccentColor(e.target.value);
    });

    // Background theme presets
    dom.bgThemePresets.addEventListener('click', (e) => {
        const btn = e.target.closest('.bg-preset');
        if (!btn) return;
        if (btn.id === 'bg-custom-btn') {
            dom.inputBgCustomColor.click();
            return;
        }
        const theme = btn.dataset.theme;
        state.config.bgTheme = theme;
        saveConfig();
        document.querySelectorAll('.bg-preset').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        applyBgTheme(theme, state.config.bgCustomColor);
        initIcons();
    });

    dom.inputBgCustomColor.addEventListener('input', (e) => {
        state.config.bgCustomColor = e.target.value;
        state.config.bgTheme = 'custom';
        saveConfig();
        document.querySelectorAll('.bg-preset').forEach(b => b.classList.remove('active'));
        dom.bgCustomBtn.classList.add('active');
        dom.bgCustomBtn.style.background = e.target.value;
        applyBgTheme('custom', e.target.value);
    });

    // Chat Send Bar — event listeners
    const sendChatMessage = async (flash) => {
        const text = dom.chatSendInput.value.trim();
        if (!text) return;

        const twitchOAuth = state.config.twitchOAuth;
        const youtubeOAuth = state.config.youtubeOAuth;
        const isTwitchAvailable = state.twitchStatus === 'active' && twitchOAuth.enabled && twitchOAuth.accessToken;
        const isYoutubeAvailable = state.youtubeStatus === 'active' && youtubeOAuth.enabled && (youtube.accessToken || youtubeOAuth.accessToken);

        let sent = false;
        if (isTwitchAvailable) {
            const ok = twitch.sendMessage(text);
                if (ok) {
                    sent = true;
                    const twitchUserId = twitchOAuth.userId || '';
                    const twitchAvatar = twitchUserId ? twitch.getAvatarUrl(twitchUserId) : (twitchOAuth.avatarUrl || '');
                    // Local echo — Twitch IRC doesn't echo sent messages back
                    handleIncomingMessage({
                        id: `twitch-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
                        platform: 'twitch',
                        username: twitchOAuth.username || 'user',
                        text: text,
                        color: '#1e90ff',
                        isMod: false,
                        isSub: false,
                        isSuperchat: false,
                        emotes: '',
                        badges: '',
                        badgeInfo: '',
                        subscriberMonths: 0,
                        roomId: '',
                        userId: twitchUserId,
                        avatarUrl: twitchAvatar,
                        timestamp: new Date()
                    });
            }
        }
        if (isYoutubeAvailable) {
            const ok = await youtube.sendMessage(text);
            if (ok) {
                sent = true;
                // No local echo for YouTube — the Live Chat API returns our own
                // sent message through polling, so echoing would duplicate it.
            }
        }

        if (sent) {
            dom.chatSendInput.value = '';
            dom.chatSendBtn.classList.add('sent-flash');
            setTimeout(() => dom.chatSendBtn.classList.remove('sent-flash'), 400);
        }
    };

    if (dom.chatSendBtn) {
        dom.chatSendBtn.addEventListener('click', sendChatMessage);
    }
    if (dom.chatSendInput) {
        dom.chatSendInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendChatMessage();
            }
        });
    }

    // 12. Sidebar Footer — Rotating Tips & Live Stats
    const tips = [
        "Click ✓ on any message to mark read",
        "Click a username to see their message history",
        "Enable Twitch OAuth for profile pictures & emotes",
        "Use the search bar to find messages",
        "Scroll-to-read arrow points to your marker",
        "BTTV, FFZ & 7TV emotes load on first message",
        "Zen mode hides the sidebar for full chat view",
        "Emote size is adjustable in Customization"
    ];
    let currentTipIndex = 0;

    if (dom.sidebarTip) {
        dom.sidebarTip.textContent = tips[0];
        setInterval(() => {
            dom.sidebarTip.style.opacity = '0';
            setTimeout(() => {
                currentTipIndex = (currentTipIndex + 1) % tips.length;
                dom.sidebarTip.textContent = tips[currentTipIndex];
                dom.sidebarTip.style.opacity = '0.5';
            }, 400);
        }, 6000);
    }

    // 13. Sidebar section toggle
    const allSections = document.querySelectorAll('.sidebar-section');
    const sidebarEl = document.querySelector('.sidebar');
    let pinnedSection = null;

    function getChildren(section) {
        return Array.from(section.children).filter(c => c.tagName !== 'H3');
    }

    function showChildren(section) {
        getChildren(section).forEach(k => {
            k.style.maxHeight = '';
            k.style.opacity = '';
            k.style.overflow = '';
            k.style.pointerEvents = '';
        });
    }

    function hideChildren(section) {
        getChildren(section).forEach(k => {
            k.style.maxHeight = '0';
            k.style.opacity = '0';
            k.style.overflow = 'hidden';
            k.style.pointerEvents = 'none';
        });
    }

    function showPinned() {
        if (!pinnedSection) return;
        pinnedSection.classList.add('pinned');
        getChildren(pinnedSection).forEach(k => {
            k.style.maxHeight = '';
            k.style.opacity = '';
            k.style.overflow = '';
            k.style.pointerEvents = '';
        });
        pinnedSection.style.borderColor = 'var(--glass-border)';
        pinnedSection.style.borderStyle = 'solid';
    }

    allSections.forEach((section) => {
        const h3 = section.querySelector('h3');
        if (!h3) return;

        // Initially hide children
        hideChildren(section);
        section.style.borderColor = 'transparent';
        section.style.borderStyle = 'none';

        // Click toggles pinned state
        h3.addEventListener('click', (e) => {
            e.stopPropagation();
            if (pinnedSection === section) {
                section.classList.remove('pinned');
                hideChildren(section);
                section.style.borderColor = 'transparent';
                section.style.borderStyle = 'none';
                pinnedSection = null;
            } else {
                if (pinnedSection) {
                    pinnedSection.classList.remove('pinned');
                    hideChildren(pinnedSection);
                    pinnedSection.style.borderColor = 'transparent';
                    pinnedSection.style.borderStyle = 'none';
                }
                pinnedSection = section;
                showPinned();
            }
        });

        // Hover to show children temporarily (only if not pinned)
        section.addEventListener('mouseenter', () => {
            if (section !== pinnedSection) {
                showChildren(section);
            }
        });
        section.addEventListener('mouseleave', () => {
            if (section !== pinnedSection) {
                hideChildren(section);
            }
        });
    });

    if (sidebarEl) {
        sidebarEl.addEventListener('mouseleave', () => {
            allSections.forEach(s => {
                if (s !== pinnedSection) {
                    s.classList.remove('pinned');
                    hideChildren(s);
                    s.style.borderColor = 'transparent';
                    s.style.borderStyle = 'none';
                }
            });
            showPinned();
        });
    }

    // 14. Run app initial state setup
    try {
        applyInitialSettings();
    } catch (e) {
        console.error('[Chatter] applyInitialSettings failed:', e);
    }
});
