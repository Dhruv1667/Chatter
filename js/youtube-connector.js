// YouTube Live Chat API connector using polling (no WebSocket available)

class YouTubeConnector {
    constructor(onMessageCallback, onStatusCallback) {
        this.onMessage = onMessageCallback;
        this.onStatus = onStatusCallback;
        this.pollInterval = null;
        this.channelId = '';
        this.apiKey = '';
        this.accessToken = '';
        this.liveChatId = '';
        this.connectTime = 0;
        this.isConnected = false;
        this.manualDisconnect = false;
        this.processedMessageIds = new Set();
        this.pollSpeed = 3000; // Poll every 3 seconds

        // Real membership badges via InnerTube (unofficial). Populated as a side-channel
        // and looked up by author name when parsing official Data API messages.
        this.videoId = '';
        this.lastError = '';
        this.memberBadges = new Map(); // authorName -> { url, title, months }
        this.onMemberBadges = null;    // called when new member badges are discovered
        this.proxyBase = (typeof window !== 'undefined' && window.location) ? window.location.origin : '';
        this._it = { active: false, apiKey: '', clientVersion: '', context: null, continuation: '', timeoutMs: 4000, timer: null };

        // Multiple API keys: rotating across keys from different Google Cloud
        // projects multiplies the effective daily quota (each key = 10k units).
        this.apiKeys = [];
        this.apiKeyIndex = 0;
        this.onApiKeyChange = null; // optional callback(idx, total) for UI feedback
    }

    setConfig(config) {
        this.apiKey = config.apiKey;
        this.accessToken = config.accessToken;
        this.channelId = config.channelId;
        // Accept an array of keys (preferred) or fall back to a single key string.
        if (Array.isArray(config.apiKeys) && config.apiKeys.length) {
            this.apiKeys = config.apiKeys;
        } else if (config.apiKey) {
            this.apiKeys = [config.apiKey];
        } else {
            this.apiKeys = [];
        }
        this.apiKeyIndex = 0;
    }

    get currentApiKey() {
        if (Array.isArray(this.apiKeys) && this.apiKeys.length) {
            return this.apiKeys[this.apiKeyIndex % this.apiKeys.length] || '';
        }
        return this.apiKey || '';
    }

    get apiKeyCount() {
        return (Array.isArray(this.apiKeys) && this.apiKeys.length) || (this.apiKey ? 1 : 0);
    }

    _rotateApiKey() {
        if (Array.isArray(this.apiKeys) && this.apiKeys.length > 1) {
            this.apiKeyIndex = (this.apiKeyIndex + 1) % this.apiKeys.length;
            if (typeof this.onApiKeyChange === 'function') {
                try { this.onApiKeyChange(this.apiKeyIndex, this.apiKeys.length); } catch (e) { /* ignore */ }
            }
        }
        return this.currentApiKey;
    }

    // GET a YouTube Data API endpoint, rotating through configured API keys when
    // one hits its daily quota (403 quotaExceeded). Returns the Response, or null
    // if every key is exhausted. `headers` is passed through (e.g. OAuth Bearer).
    async _ytGet(path, paramsObj, headers = {}) {
        const count = this.apiKeyCount;
        if (count === 0) return null;
        let lastResponse = null;
        for (let attempt = 0; attempt < count; attempt++) {
            const p = new URLSearchParams(paramsObj);
            p.set('key', this.currentApiKey);
            const url = `https://www.googleapis.com/youtube/v3/${path}?${p}`;
            let resp;
            try {
                resp = await fetch(url, { headers });
            } catch (err) {
                console.warn('[YT] Network error on', path, '-', err?.message || err);
                this._rotateApiKey();
                lastResponse = null;
                continue;
            }
            if (resp.status === 403) {
                const body = await resp.json().catch(() => ({}));
                const reason = body?.error?.errors?.[0]?.reason || '';
                const msg = (body?.error?.message || '').toLowerCase();
                if (reason === 'quotaExceeded' || reason === 'rateLimitExceeded' || msg.includes('quota')) {
                    console.warn(`[YT] API key #${this.apiKeyIndex + 1}/${count} quota exceeded — rotating to next key`);
                    this._rotateApiKey();
                    lastResponse = resp;
                    continue;
                }
            }
            return resp;
        }
        return lastResponse;
    }

    async connect(channelId) {
        this.disconnect();
        
        if (!channelId && !this.channelId) {
            this.onStatus('offline');
            return;
        }
        
        this.channelId = channelId || this.channelId;
        this.manualDisconnect = false;
        this.lastError = '';
        this.onStatus('connecting');

        try {
            // First, get the live stream details to find the liveChatId
            const streamData = await this.getLiveStreamInfo();
            if (!streamData) {
                this.onStatus('error', this.lastError || 'Could not connect to a live stream.');
                return;
            }

            this.liveChatId = streamData.liveChatId;
            this.connectTime = Date.now();
            this.isConnected = true;
            this.onStatus('active');
            this.startPolling();
            // Best-effort: fetch real membership badges via InnerTube (never blocks chat)
            this.startInnerTubeBadges().catch(err => console.warn('[YT] InnerTube badges unavailable:', err?.message || err));
        } catch (error) {
            console.error('YouTube connection error:', error);
            this.onStatus('error', this.lastError || error?.message || 'Connection error.');
        }
    }

    async getLiveStreamInfo() {
        // Search for the channel's active live broadcast directly (public streams)
        const fromSearch = await this.searchLiveBroadcast();
        if (fromSearch) return fromSearch;
        // search.list only returns PUBLIC broadcasts, so an unlisted/private stream
        // won't be found there. Fall back to the authenticated user's own active
        // live broadcasts (liveBroadcasts.list covers unlisted ones the owner can see).
        console.log('[YT] search.list found no public stream — trying authenticated liveBroadcasts (covers unlisted).');
        return await this.getLiveStreamInfoByBroadcasts();
    }

    async searchLiveBroadcast() {
        try {
            const response = await this._ytGet('search', {
                part: 'snippet',
                channelId: this.channelId,
                eventType: 'live',
                type: 'video',
                maxResults: 1
            });
            if (!response) {
                this.lastError = 'YouTube API quota exceeded for today.';
                return null;
            }
            const data = await response.json();

            if (data.error) {
                const reason = data.error.errors?.[0]?.reason || data.error.status || '';
                console.error(`[YT] search.list failed: ${data.error.code} ${reason} - ${data.error.message}`);
                this.lastError = reason === 'quotaExceeded'
                    ? 'YouTube API quota exceeded for today.'
                    : `YouTube API error: ${data.error.message}`;
                return null;
            }

            if (data.items && data.items.length > 0) {
                const videoId = data.items[0].id.videoId;
                this.videoId = videoId;
                // Now get the live chat ID for this video
                return await this.getLiveChatIdFromVideo(videoId);
            }
            console.warn('[YT] No active live broadcast found for channel', this.channelId);
            this.lastError = 'No active live stream found on this channel right now.';
        } catch (error) {
            console.error('[YT] Failed to search live broadcast:', error);
            this.lastError = 'Network error contacting YouTube.';
        }
        
        return null;
    }

    async getLiveChatIdFromVideo(videoId) {
        try {
            const response = await this._ytGet('videos', {
                part: 'liveStreamingDetails',
                id: videoId
            });
            if (!response) {
                this.lastError = 'YouTube API quota exceeded for today.';
                return null;
            }
            const data = await response.json();

            if (data.error) {
                const reason = data.error.errors?.[0]?.reason || data.error.status || '';
                console.error(`[YT] videos.list failed: ${data.error.code} ${reason} - ${data.error.message}`);
                this.lastError = reason === 'quotaExceeded'
                    ? 'YouTube API quota exceeded for today.'
                    : `YouTube API error: ${data.error.message}`;
                return null;
            }

            if (data.items && data.items.length > 0) {
                const video = data.items[0];
                if (video.liveStreamingDetails && video.liveStreamingDetails.activeLiveChatId) {
                    return {
                        liveChatId: video.liveStreamingDetails.activeLiveChatId,
                        title: video.snippet?.title
                    };
                }
                console.warn('[YT] Video has no active live chat (stream may have ended).');
                this.lastError = 'The live stream has no active chat (it may have ended).';
            }
        } catch (error) {
            console.error('[YT] Failed to get live chat ID:', error);
            this.lastError = 'Network error contacting YouTube.';
        }
        
        return null;
    }

    // Fallback for unlisted/private live streams. liveBroadcasts.list with mine=true
    // returns the authenticated user's own active broadcasts regardless of privacy
    // status, unlike search.list which is public-only.
    async getLiveStreamInfoByBroadcasts() {
        if (!this.accessToken) {
            console.debug('[YT] Skipping liveBroadcasts fallback — no OAuth access token');
            return null;
        }

        const params = new URLSearchParams({
            part: 'snippet,contentDetails,status',
            broadcastStatus: 'active',
            mine: 'true'
        });
        const url = `https://www.googleapis.com/youtube/v3/liveBroadcasts?${params}`;

        try {
            const response = await fetch(url, {
                headers: { 'Authorization': `Bearer ${this.accessToken}` }
            });
            const data = await response.json();

            if (data.error) {
                console.warn('[YT] liveBroadcasts.list failed:', data.error.code, data.error.message);
                this.lastError = `YouTube API error: ${data.error.message}`;
                return null;
            }

            const items = (data.items || []).filter(it => it.status && it.status.lifeCycleStatus === 'live');
            if (items.length === 0) {
                console.warn('[YT] No active (live) broadcasts for the authenticated account.');
                return null;
            }

            const bc = items[0];
            const liveChatId = bc.snippet && bc.snippet.liveChatId;
            const videoId = bc.contentDetails && (bc.contentDetails.boundStreamId || bc.contentDetails.relatedVideoId);

            if (liveChatId) {
                if (videoId) this.videoId = videoId;
                return { liveChatId, title: bc.snippet && bc.snippet.title };
            }
            if (videoId) {
                return await this.getLiveChatIdFromVideo(videoId);
            }
            console.warn('[YT] Active broadcast has no live chat id.');
            return null;
        } catch (error) {
            console.error('[YT] Failed liveBroadcasts.list:', error);
            this.lastError = 'Network error contacting YouTube.';
            return null;
        }
    }

    startPolling() {
        if (this.pollInterval) clearInterval(this.pollInterval);

        this.startLivePolling();
    }

    startLivePolling() {
        this._pollFn = async () => {
            if (this.manualDisconnect || !this.isConnected) return;
            
            try {
                await this.fetchMessages();
            } catch (error) {
                console.error('YouTube polling error:', error);
                if (error.message?.includes('quota') || error.message?.includes('403')) {
                    this.onStatus('error');
                    this.stopPolling();
                }
            }
        };
        
        this.pollInterval = setInterval(this._pollFn, this.pollSpeed);
    }

    async fetchMessages() {
        if (!this.liveChatId) return;

        // Always fetch the most recent live messages only (no historical backfill).
        const response = await this._ytGet('liveChat/messages', {
            part: 'snippet,authorDetails',
            liveChatId: this.liveChatId,
            maxResults: 200
        });

        if (!response) {
            throw new Error('YouTube API error: 403 - quota exceeded on all keys');
        }
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(`YouTube API error: ${response.status} - ${error.error?.message || 'Unknown'}`);
        }

        const data = await response.json();

        if (data.items && data.items.length > 0) {
            for (const item of data.items) {
                this.parseMessage(item);
            }
        }

        // Update polling interval based on YouTube's recommendation
        if (data.pollingIntervalMillis) {
            this.pollSpeed = Math.max(1000, data.pollingIntervalMillis);
            if (this.pollInterval && this._pollFn) {
                clearInterval(this.pollInterval);
                this.pollInterval = setInterval(this._pollFn, this.pollSpeed);
            }
        }
    }

    parseMessage(item) {
        const snippet = item.snippet;
        const author = item.authorDetails;
        
        if (!snippet || !author) return;

        // Only surface messages sent after we joined — skip the live buffer that
        // predates the join so we never load older messages on connect.
        if (this.connectTime && snippet.publishedAt) {
            const published = new Date(snippet.publishedAt).getTime();
            if (published < this.connectTime) return;
        }

        const messageId = item.id;
        
        // Skip if we've already processed this message
        if (this.processedMessageIds.has(messageId)) return;
        this.processedMessageIds.add(messageId);
        
        // Limit Set size to prevent memory leaks (keep last 5000 messages)
        if (this.processedMessageIds.size > 5000) {
            const firstIds = [...this.processedMessageIds].slice(0, 1000);
            firstIds.forEach(id => this.processedMessageIds.delete(id));
        }

        const messageText = snippet.displayMessage || '';
        const username = author.displayName || 'Anonymous';
        const isMod = author.isChatModerator || author.isChatOwner;

        // Real membership badge (from InnerTube side-channel), matched by author name.
        // The Data API's `isChatSponsor` flag is unreliable (frequently false even for
        // real members), so the InnerTube badge map is the source of truth: if the user
        // has a captured membership badge, treat them as a member.
        let memberBadgeUrl = '';
        let memberBadgeTitle = '';
        let memberMonths = 0;
        const mb = this.memberBadges.get(username);
        if (mb) {
            memberBadgeUrl = mb.url || '';
            memberBadgeTitle = mb.title || '';
            memberMonths = mb.months || 0;
        }
        const isSub = author.isChatSponsor || !!mb;

        // Get color from author details or generate consistent color
        let color = this.generateUserColor(username);

        // Check for Super Chat
        const isSuperchat = snippet.type === 'superChatEvent';
        let superchatAmount = '';
        if (isSuperchat && snippet.superChatDetails) {
            superchatAmount = snippet.superChatDetails.amountDisplayString || '';
        }

        const parsedMessage = {
            id: `yt-${messageId}`,
            platform: 'youtube',
            youtubeChannelId: this.channelId,
            userId: author.channelId || '',
            username: username,
            text: messageText,
            color: color,
            isMod: isMod,
            isSub: isSub,
            isSuperchat: isSuperchat,
            superchatAmount: superchatAmount,
            badges: isSub ? 'member' : '',
            badgeInfo: '',
            memberBadgeUrl: memberBadgeUrl,
            memberBadgeTitle: memberBadgeTitle,
            subscriberMonths: memberMonths,
            avatarUrl: author.profileImageUrl || '',
            timestamp: new Date(snippet.publishedAt)
        };

        this.onMessage(parsedMessage);
    }

    generateUserColor(username) {
        const colors = [
            '#ff4d4d', '#4da6ff', '#4dff88', '#ff994d', '#b34dff',
            '#4dffff', '#ff4d99', '#88cc4d', '#ff664d', '#4d88ff',
            '#cc4dff', '#4dccb3', '#ffcc4d', '#ff4d4d', '#4d4dff'
        ];
        let hash = 0;
        for (let i = 0; i < username.length; i++) {
            hash = username.charCodeAt(i) + ((hash << 5) - hash);
        }
        const index = Math.abs(hash) % colors.length;
        return colors[index];
    }

    stopPolling() {
        if (this.pollInterval) {
            clearInterval(this.pollInterval);
            this.pollInterval = null;
        }
    }

    disconnect() {
        this.manualDisconnect = true;
        this.stopPolling();
        this.stopInnerTubeBadges();
        this.isConnected = false;
        this.liveChatId = '';
        this.videoId = '';
        this.processedMessageIds.clear();
        this.onStatus('offline');
    }

    // ===== Real membership badges (via launcher-side InnerTube poller) =====
    // YouTube only generates the initial chat continuation client-side, so the
    // launcher (which bundles a browser) captures it and polls get_live_chat
    // itself, exposing the resulting badge map at /api/yt-member-badges.

    async startInnerTubeBadges() {
        if (this._it.active) return;
        if (!this.videoId) return;
        this._it.active = true;
        this._it.base = (typeof window !== 'undefined' && window.location)
            ? window.location.origin : 'http://localhost:8890';

        // Ask the launcher to load the hidden chat view and capture the token.
        try {
            await fetch(`${this._it.base}/api/yt-capture`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ videoId: this.videoId })
            });
        } catch (e) { console.warn('[YT] failed to request badge capture:', e?.message || e); }

        this._innerTubeLoop();
    }

    stopInnerTubeBadges() {
        this._it.active = false;
        if (this._it.timer) { clearTimeout(this._it.timer); this._it.timer = null; }
        this.memberBadges.clear();
    }

    _innerTubeLoop() {
        if (!this._it.active || this.manualDisconnect) return;
        this._pollLauncherBadges()
            .catch(err => console.warn('[YT] badge poll error:', err?.message || err))
            .finally(() => {
                if (this._it.active && !this.manualDisconnect) {
                    this._it.timer = setTimeout(() => this._innerTubeLoop(), 4000);
                }
            });
    }

    async _pollLauncherBadges() {
        const resp = await fetch(`${this._it.base}/api/yt-member-badges`);
        if (!resp.ok) {
            console.warn('[YT] badge endpoint returned', resp.status, '(are you running inside Chatter.exe?)');
            return;
        }
        const data = await resp.json();
        const badges = data?.badges || {};
        const before = this.memberBadges.size;
        for (const name of Object.keys(badges)) {
            const b = badges[name];
            if (!b) continue;
            this.memberBadges.set(name, {
                url: b.url || '',
                title: b.title || 'Member',
                months: b.months || 0
            });
        }
        this._it.lastDebug = data?.debug || null;
        this._it._dbgTick = (this._it._dbgTick || 0) + 1;
        if (this.memberBadges.size !== before) {
            console.log(`[YT] member badges: ${this.memberBadges.size} known`, data?.debug);
            // New member badges discovered — retroactively fill any pending placeholders.
            if (typeof this.onMemberBadges === 'function') {
                try { this.onMemberBadges(); } catch (e) { console.warn('[YT] onMemberBadges error:', e?.message || e); }
            }
        } else if (this.memberBadges.size === 0 && this._it._dbgTick % 4 === 0) {
            console.log('[YT] badge diag (still 0):', data?.debug || '(no debug)');
        }
        if (this.memberBadges.size > 4000) {
            const keys = [...this.memberBadges.keys()].slice(0, 1000);
            keys.forEach(k => this.memberBadges.delete(k));
        }
    }

    // Finds `<marker> = { ... }` in a page and returns the parsed object using brace matching.
    _extractJsonObject(html, marker) {
        const idx = html.indexOf(marker);
        if (idx === -1) return null;
        const braceStart = html.indexOf('{', idx);
        if (braceStart === -1) return null;

        let depth = 0, inStr = false, esc = false;
        for (let i = braceStart; i < html.length; i++) {
            const ch = html[i];
            if (inStr) {
                if (esc) esc = false;
                else if (ch === '\\') esc = true;
                else if (ch === '"') inStr = false;
            } else {
                if (ch === '"') inStr = true;
                else if (ch === '{') depth++;
                else if (ch === '}') {
                    depth--;
                    if (depth === 0) {
                        const jsonStr = html.slice(braceStart, i + 1);
                        try { return JSON.parse(jsonStr); } catch (e) { return null; }
                    }
                }
            }
        }
        return null;
    }

    async testConnection() {
        if (!this.apiKeyCount) {
            return { success: false, message: 'API Key required' };
        }

        try {
            const response = await this._ytGet('channels', {
                part: 'snippet',
                id: this.channelId || 'UC_x5XG1OV2P6uZZ5FSM9Ttw' // Default to a known channel
            });

            if (response && response.ok) {
                return { success: true, message: 'API Key valid' };
            } else {
                const error = response ? await response.json().catch(() => ({})) : {};
                return { success: false, message: error.error?.message || 'Invalid API Key' };
            }
        } catch (error) {
            return { success: false, message: 'Connection failed' };
        }
    }

    async sendMessage(message) {
        if (!this.liveChatId) {
            console.error('[YT] Cannot send message: Not connected/no liveChatId');
            return false;
        }
        if (!this.accessToken) {
            console.warn('[YT] Cannot send message: No access token configured');
            return false;
        }

        const url = 'https://www.googleapis.com/youtube/v3/liveChat/messages?part=snippet';
        const body = {
            snippet: {
                liveChatId: this.liveChatId,
                type: 'textMessageEvent',
                textMessageDetails: {
                    messageText: message
                }
            }
        };

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(body)
            });

            if (response.ok) {
                console.log('[YT] Message sent successfully');
                return true;
            } else {
                const errBody = await response.json().catch(() => ({}));
                console.error('[YT] Send message failed:', response.status, errBody);
                return false;
            }
        } catch (error) {
            console.error('[YT] Error sending message:', error);
            return false;
        }
    }

    // Permanently ban a user from the live chat. YouTube's API only supports a
    // permanent ban (no native timeout), so `channelId` is the banned user's id.
    // Returns { success, message }.
    async banUser(channelId) {
        if (!this.liveChatId) {
            return { success: false, message: 'Not connected to a live chat' };
        }
        if (!this.accessToken) {
            return { success: false, message: 'YouTube OAuth required for moderation' };
        }
        if (!channelId) {
            return { success: false, message: 'Target channel id not found' };
        }

        const url = 'https://www.googleapis.com/youtube/v3/liveChatBans?part=id,snippet';
        const body = {
            snippet: {
                liveChatId: this.liveChatId,
                type: 'permanent',
                bannedUserDetails: {
                    channelId: channelId
                }
            }
        };

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(body)
            });
            if (response.ok) {
                return { success: true, message: `Banned user ${channelId}` };
            } else {
                const errBody = await response.json().catch(() => ({}));
                const msg = errBody?.error?.message || `YouTube ban failed (${response.status})`;
                console.error('[YT] Ban user failed:', response.status, errBody);
                return { success: false, message: msg };
            }
        } catch (error) {
            console.error('[YT] Error banning user:', error);
            return { success: false, message: 'Network error during moderation' };
        }
    }
}

window.YouTubeConnector = YouTubeConnector;