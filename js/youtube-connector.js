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
        this.nextPageToken = '';
        this.isConnected = false;
        this.manualDisconnect = false;
        this.processedMessageIds = new Set();
        this.pollSpeed = 3000; // Poll every 3 seconds
        this.onBulkMessages = null;
        this._bulkBuffer = [];
        this.isBulkLoading = false;

        // Real membership badges via InnerTube (unofficial). Populated as a side-channel
        // and looked up by author name when parsing official Data API messages.
        this.videoId = '';
        this.lastError = '';
        this.memberBadges = new Map(); // authorName -> { url, title, months }
        this.onMemberBadges = null;    // called when new member badges are discovered
        this.proxyBase = (typeof window !== 'undefined' && window.location) ? window.location.origin : '';
        this._it = { active: false, apiKey: '', clientVersion: '', context: null, continuation: '', timeoutMs: 4000, timer: null };
    }

    setConfig(config) {
        this.apiKey = config.apiKey;
        this.accessToken = config.accessToken;
        this.channelId = config.channelId;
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
        // Search for the channel's active live broadcast directly
        return await this.searchLiveBroadcast();
    }

    async searchLiveBroadcast() {
        const params = new URLSearchParams({
            part: 'snippet',
            channelId: this.channelId,
            eventType: 'live',
            type: 'video',
            key: this.apiKey,
            maxResults: 1
        });

        const url = `https://www.googleapis.com/youtube/v3/search?${params}`;
        
        try {
            const response = await fetch(url);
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
        const params = new URLSearchParams({
            part: 'liveStreamingDetails',
            id: videoId,
            key: this.apiKey
        });

        const url = `https://www.googleapis.com/youtube/v3/videos?${params}`;
        
        try {
            const response = await fetch(url);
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

    startPolling() {
        if (this.pollInterval) clearInterval(this.pollInterval);
        
        this.fetchOldMessages().then(() => {
            this.startLivePolling();
        }).catch(error => {
            console.error('Failed to fetch old messages, starting live polling:', error);
            this.startLivePolling();
        });
    }

    async fetchOldMessages() {
        if (!this.liveChatId) {
            console.warn('[YT] fetchOldMessages: no liveChatId, skipping');
            return;
        }
        
        console.log(`[YT] fetchOldMessages: liveChatId=${this.liveChatId}`);
        let pageToken = '';
        let pagesFetched = 0;
        const maxPages = 5;
        const allMessages = [];

        while (pagesFetched < maxPages) {
            try {
                const params = new URLSearchParams({
                    part: 'snippet,authorDetails',
                    liveChatId: this.liveChatId,
                    key: this.apiKey,
                    maxResults: 200
                });

                if (pageToken) {
                    params.append('pageToken', pageToken);
                }

                const url = `https://www.googleapis.com/youtube/v3/liveChat/messages?${params}`;
                const response = await fetch(url);

                if (!response.ok) {
                    const errBody = await response.json().catch(() => ({}));
                    console.error(`[YT] fetchOldMessages: HTTP ${response.status}`, errBody);
                    break;
                }

                const data = await response.json();
                const itemCount = data.items ? data.items.length : 0;
                console.log(`[YT] fetchOldMessages: page ${pagesFetched + 1} got ${itemCount} items`);

                if (itemCount > 0) {
                    allMessages.push(...data.items);
                }

                if (itemCount < 200) break;
                if (!data.nextPageToken) break;

                pageToken = data.nextPageToken;
                pagesFetched++;
            } catch (error) {
                console.error('[YT] fetchOldMessages: network error', error);
                break;
            }
        }

        console.log(`[YT] fetchOldMessages: total ${allMessages.length} old messages collected`);

        // Batch-load: buffer all parsed messages, then send in one bulk callback
        // to avoid per-message DOM rendering overhead
        this.isBulkLoading = true;
        this._bulkBuffer = [];

        for (const item of allMessages) {
            this.parseMessage(item);
        }

        const buffered = this._bulkBuffer.splice(0);
        this._bulkBuffer = [];
        this.isBulkLoading = false;

        if (buffered.length > 0 && this.onBulkMessages) {
            console.log(`[YT] fetchOldMessages: rendering ${buffered.length} messages in bulk`);
            this.onBulkMessages(buffered);
        }

        // Do NOT set nextPageToken here — the token from paginating backwards
        // through old messages points to even older messages. For live polling,
        // we need to start fresh (no token) to get the most recent messages
        // and then follow forward from there.
        this.nextPageToken = '';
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

        // Always call without pageToken to get the most recent messages.
        // The YouTube Live Chat API's nextPageToken goes BACKWARD (older messages),
        // so using it for polling would scroll into history instead of getting new messages.
        // processedMessageIds handles deduplication with previously fetched messages.
        const params = new URLSearchParams({
            part: 'snippet,authorDetails',
            liveChatId: this.liveChatId,
            key: this.apiKey,
            maxResults: 200
        });

        const url = `https://www.googleapis.com/youtube/v3/liveChat/messages?${params}`;
        
        const response = await fetch(url);
        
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

        if (this.isBulkLoading) {
            this._bulkBuffer.push(parsedMessage);
        } else {
            this.onMessage(parsedMessage);
        }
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
        this.nextPageToken = '';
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
        if (!this.apiKey) {
            return { success: false, message: 'API Key required' };
        }

        try {
            const params = new URLSearchParams({
                part: 'snippet',
                id: this.channelId || 'UC_x5XG1OV2P6uZZ5FSM9Ttw', // Default to a known channel
                key: this.apiKey
            });

            const url = `https://www.googleapis.com/youtube/v3/channels?${params}`;
            const response = await fetch(url);
            
            if (response.ok) {
                return { success: true, message: 'API Key valid' };
            } else {
                const error = await response.json().catch(() => ({}));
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
}

window.YouTubeConnector = YouTubeConnector;