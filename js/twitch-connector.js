// Twitch IRC chat client using WebSockets

class TwitchConnector {
    constructor(onMessageCallback, onStatusCallback) {
        this.socket = null;
        this.channel = '';
        this.onMessage = onMessageCallback;
        this.onStatus = onStatusCallback;
        this.reconnectTimeout = null;
        this.joinTimeout = null;
        this.isConnected = false;
        this.manualDisconnect = false;
        this.isReconnecting = false;
        this.oauthConfig = null;
        this.profileImageCache = new Map();
        this.pendingUserIds = new Set();
        this.profileFetchTimer = null;
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 10;
        this.isOAuthSession = false;
        this.oauthAuthRetries = 0;
        this.maxOAuthAuthRetries = 1;
    }

    setOAuthConfig(oauthConfig) {
        const tokenChanged = oauthConfig.accessToken !== this.oauthConfig?.accessToken;
        console.log('[Twitch] setOAuthConfig:', {
            enabled: oauthConfig.enabled,
            clientId: oauthConfig.clientId ? oauthConfig.clientId.substring(0, 6) + '...' : 'none',
            username: oauthConfig.username || 'none',
            hasToken: !!oauthConfig.accessToken,
            tokenChanged
        });
        this.oauthConfig = oauthConfig;
        // Cache the moderator's user id so moderation calls (ban/timeout) can use it
        // as the required moderator_id without re-resolving it each time.
        this.moderatorId = oauthConfig.moderatorId || oauthConfig.userId || null;
        this._broadcasterId = null;
        // Clear profile cache when token changes so stale empty entries get re-fetched
        if (tokenChanged) {
            this.profileImageCache.clear();
            this.pendingUserIds.clear();
            if (oauthConfig.accessToken && window.badgeManager) {
                // Re-try channels that previously had no credentials
                window.badgeManager.retryNoCredsChannels();
            }
        }
    }

    connect(channelName) {
        // Clear any pending reconnect
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        if (this.joinTimeout) {
            clearTimeout(this.joinTimeout);
            this.joinTimeout = null;
        }

        const wasConnected = this.isConnected;
        if (this.socket) {
            this.isReconnecting = true;
            this.socket.close();
            this.socket = null;
        }
        this.isConnected = false;

        if (!channelName) return;
        this.channel = channelName.trim().toLowerCase();
        this.manualDisconnect = false;
        this.oauthAuthRetries = 0;
        this.onStatus('connecting');

        let username, password;
        
        if (this.oauthConfig && this.oauthConfig.enabled && this.oauthConfig.accessToken && this.oauthConfig.username) {
            username = this.oauthConfig.username;
            password = `oauth:${this.oauthConfig.accessToken}`;
            this.isOAuthSession = true;
            console.log(`[Twitch] Connecting to #${this.channel} with OAuth as "${username}" (clientId: ${this.oauthConfig.clientId ? this.oauthConfig.clientId.substring(0, 6) + '...' : 'MISSING'})`);
        } else {
            const justinfanId = Math.floor(10000 + Math.random() * 89999);
            username = `justinfan${justinfanId}`;
            password = 'SCHMOOPIE';
            this.isOAuthSession = false;
            console.log(`[Twitch] Connecting to #${this.channel} as anonymous ${username}`);
        }

        try {
            this.socket = new WebSocket('wss://irc-ws.chat.twitch.tv:443');

            let capNegotiated = false;

            this.socket.onopen = () => {
                console.log(`[Twitch] WebSocket connected, requesting capabilities...`);
                this.socket.send('CAP REQ :twitch.tv/tags twitch.tv/commands twitch.tv/membership');
            };

            this.socket.onmessage = (event) => {
                const data = event.data;

                if (!capNegotiated) {
                    if (data.includes('CAP * ACK') || data.includes('CAP * NAK')) {
                        capNegotiated = true;
                        console.log(`[Twitch] Capabilities negotiated, sending auth...`);
                        this.socket.send('CAP END');
                        this.socket.send(`PASS ${password}`);
                        this.socket.send(`NICK ${username}`);
                        this.socket.send(`JOIN #${this.channel}`);
                        this.joinTimeout = setTimeout(() => {
                            if (!this.isConnected && !this.manualDisconnect) {
                                this.onStatus('error');
                            }
                        }, 10000);

                        // Strip the CAP line(s) and process any remaining messages in this frame
                        const remaining = data.split('\r\n').filter(l => l && !l.includes('CAP *')).join('\r\n');
                        if (remaining) {
                            this.handleRawMessage(remaining);
                        }
                        return;
                    }
                    // If first message is not CAP-related, skip negotiation and auth directly
                    capNegotiated = true;
                    console.log(`[Twitch] No CAP response, proceeding with auth...`);
                    this.socket.send(`PASS ${password}`);
                    this.socket.send(`NICK ${username}`);
                    this.socket.send(`JOIN #${this.channel}`);
                    this.joinTimeout = setTimeout(() => {
                        if (!this.isConnected && !this.manualDisconnect) {
                            this.onStatus('error');
                        }
                    }, 10000);
                }

                this.handleRawMessage(data);
            };

            this.socket.onerror = (error) => {
                console.error('Twitch WebSocket error:', error);
                this.onStatus('error');
            };

            this.socket.onclose = () => {
                this.isConnected = false;
                console.log('Twitch WebSocket closed.');
                if (this.isReconnecting) {
                    this.isReconnecting = false;
                    return; // Don't update status, connect() is handling it
                }
                if (!this.manualDisconnect) {
                    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
                        console.error(`Twitch reconnect failed after ${this.maxReconnectAttempts} attempts.`);
                        this.onStatus('error');
                        return;
                    }
                    this.reconnectAttempts++;
                    const delay = Math.min(5000 * Math.pow(2, this.reconnectAttempts - 1), 60000);
                    console.log(`Twitch reconnecting in ${delay / 1000}s (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})...`);
                    this.onStatus('reconnecting');
                    this.reconnectTimeout = setTimeout(() => this.connect(this.channel), delay);
                } else {
                    this.onStatus('offline');
                }
            };
        } catch (err) {
            console.error('Failed to instantiate Twitch WebSocket:', err);
            this.onStatus('error');
        }
    }

    disconnect() {
        this.manualDisconnect = true;
        this.isReconnecting = false;
        this.reconnectAttempts = 0;
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        if (this.joinTimeout) {
            clearTimeout(this.joinTimeout);
            this.joinTimeout = null;
        }
        if (this.socket) {
            this.socket.onclose = null;
            this.socket.close();
            this.socket = null;
        }
        this.isConnected = false;
        this.profileImageCache.clear();
        this.pendingUserIds.clear();
    }

    handleRawMessage(rawData) {
        // Raw data can contain multiple IRC messages separated by line breaks
        const lines = rawData.split('\r\n');
        
        for (let line of lines) {
            if (!line) continue;

            // Respond to Twitch PING commands to keep the socket alive
            if (line.startsWith('PING')) {
                this.socket.send('PONG :tmi.twitch.tv');
                continue;
            }

            // Detect authentication failure — retry OAuth once, then fall back to anonymous
            if (line.includes('Login unsuccessful') || line.includes('Login authentication failed')) {
                // Don't toggle manualDisconnect back — onclose handler checks it
                // connect() will reset it to false
                if (this.oauthAuthRetries < this.maxOAuthAuthRetries && this.oauthConfig?.accessToken && this.oauthConfig?.username) {
                    this.oauthAuthRetries++;
                    const delay = this.oauthAuthRetries * 3000;
                    console.warn(`[Twitch] OAuth auth failed (attempt ${this.oauthAuthRetries}), retrying in ${delay}ms...`);
                    this.manualDisconnect = true;
                    if (this.socket) { this.socket.onclose = null; try { this.socket.close(); } catch {} }
                    setTimeout(() => this.connect(this.channel), delay);
                    continue;
                }
                console.warn('[Twitch] OAuth authentication failed, falling back to anonymous mode');
                this.oauthAuthRetries = 0;
                if (this.oauthConfig?.enabled) {
                    this.oauthConfig.enabled = false;
                }
                this.reconnectAttempts = 0;
                this.manualDisconnect = true;
                if (this.socket) {
                    this.socket.onclose = null;
                    try { this.socket.close(); } catch {}
                }
                this.connect(this.channel);
                continue;
            }

            // Successful JOIN verification
            if (line.includes('JOIN #' + this.channel)) {
                this.isConnected = true;
                this.reconnectAttempts = 0;
                if (this.joinTimeout) {
                    clearTimeout(this.joinTimeout);
                    this.joinTimeout = null;
                }
                this.onStatus('active');
                console.log(`[Twitch] Successfully joined #${this.channel}`);
                continue;
            }

            // Parse PRIVMSG lines (regular chat message lines)
            if (line.includes('PRIVMSG')) {
                this.parsePrivMsg(line);
            }
        }
    }

    parsePrivMsg(line) {
        let tags = {};
        let ircMessage = line;

        // Parse IRC v3 Tags if they exist
        if (line.startsWith('@')) {
            const spaceIdx = line.indexOf(' ');
            if (spaceIdx !== -1) {
                const tagsStr = line.substring(1, spaceIdx);
                ircMessage = line.substring(spaceIdx + 1);

                tagsStr.split(';').forEach(tag => {
                    const eqIdx = tag.indexOf('=');
                    if (eqIdx !== -1) {
                        const key = tag.substring(0, eqIdx);
                        const val = tag.substring(eqIdx + 1);
                        tags[key] = val;
                    }
                });
            }
        }

        // Parse IRC user prefix & message content
        // Format: :user!user@user.tmi.twitch.tv PRIVMSG #channel :message content
        const parts = ircMessage.split('PRIVMSG');
        if (parts.length < 2) return;

        const senderInfo = parts[0].trim();
        const chatRest = parts.slice(1).join('PRIVMSG').trim(); // handle PRIVMSG in chat

        // Extract nick from :nick!user@host
        let username = 'Anonymous';
        const nickMatch = senderInfo.match(/:(\w+)!/);
        if (nickMatch) {
            username = nickMatch[1];
        }

        // Get display name from tag (respects capitalization)
        if (tags['display-name']) {
            username = tags['display-name'];
        }

        // Get message text (everything after the first ':')
        const colonIdx = chatRest.indexOf(':');
        if (colonIdx === -1) return;
        const messageText = chatRest.substring(colonIdx + 1);

        // Determine user roles/badges
        let isMod = false;
        let isSubscriber = false;

        if (tags['mod'] === '1' || senderInfo.includes(`@${this.channel}.tmi.twitch.tv`)) {
            isMod = true;
        }
        if (tags['subscriber'] === '1') {
            isSubscriber = true;
        }

        // Fallback checks via badges tag
        if (tags['badges']) {
            const badgesStr = tags['badges'];
            if (badgesStr.includes('moderator/')) isMod = true;
            if (badgesStr.includes('subscriber/') || badgesStr.includes('founder/')) isSubscriber = true;
            if (badgesStr.includes('broadcaster/')) {
                isMod = true;
                isSubscriber = true;
            }
        }

        // Parse subscriber months from badge-info
        let subscriberMonths = 0;
        const badgeInfo = tags['badge-info'] || '';
        const subMatch = badgeInfo.match(/subscriber\/(\d+)/);
        const founderMatch = badgeInfo.match(/founder\/(\d+)/);
        if (subMatch) subscriberMonths = parseInt(subMatch[1]);
        else if (founderMatch) subscriberMonths = parseInt(founderMatch[1]);

        // Message color
        let color = tags['color'] || this.generateUserColor(username);

        // Package and trigger callback
        const parsedMessage = {
            id: tags['id'] || `twitch-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
            platform: 'twitch',
            username: username,
            text: messageText,
            color: color,
            isMod: isMod,
            isSub: isSubscriber,
            isSuperchat: false,
            emotes: tags['emotes'] || '',
            badges: tags['badges'] || '',
            badgeInfo: tags['badge-info'] || '',
            subscriberMonths: subscriberMonths,
            roomId: tags['room-id'] || '',
            userId: tags['user-id'] || '',
            avatarUrl: this.getAvatarUrl(tags['user-id'] || ''),
            timestamp: new Date()
        };

        // Queue profile image fetch for unknown users (only if OAuth credentials exist)
        const uid = tags['user-id'] || '';
        if (uid && !this.profileImageCache.has(uid) && this.oauthConfig?.accessToken) {
            this.pendingUserIds.add(uid);
            this.scheduleProfileFetch();
        }

        this.onMessage(parsedMessage);
    }

    // Helper to generate a random consistent color for users who haven't set a Twitch color
    generateUserColor(username) {
        const colors = [
            '#ff4a4a', '#3b97ff', '#2ed573', '#ffa502', '#ff4757',
            '#1e90ff', '#eccc68', '#70a1ff', '#78e08f', '#f6b93b',
            '#a29bfe', '#fd79a8', '#00cec9', '#ffeaa7', '#fab1a0'
        ];
        let hash = 0;
        for (let i = 0; i < username.length; i++) {
            hash = username.charCodeAt(i) + ((hash << 5) - hash);
        }
        const index = Math.abs(hash) % colors.length;
        return colors[index];
    }

    // ── Profile Image Fetching (Helix API) ───────────────────────────

    getAvatarUrl(userId) {
        return this.profileImageCache.get(userId) || '';
    }

    onProfileUpdate(userId, avatarUrl) {
        // Override in app.js to update rendered messages
    }

    scheduleProfileFetch() {
        if (this.profileFetchTimer) return;
        this.profileFetchTimer = setTimeout(() => {
            this.profileFetchTimer = null;
            this.fetchPendingProfiles();
        }, 0);
    }

    async fetchPendingProfiles() {
        this.profileFetchTimer = null;
        if (this.pendingUserIds.size === 0) return;

        const ids = [...this.pendingUserIds];
        this.pendingUserIds.clear();

        // Helix API allows up to 100 user IDs per request
        for (let i = 0; i < ids.length; i += 100) {
            const batch = ids.slice(i, i + 100);
            await this.fetchProfileBatch(batch);
        }
    }

    async fetchProfileBatch(userIds) {
        if (!this.oauthConfig?.accessToken || !this.oauthConfig?.clientId) {
            console.debug('[Twitch] Skipping profile fetch — missing OAuth config:', {
                enabled: this.oauthConfig?.enabled,
                hasToken: !!this.oauthConfig?.accessToken,
                hasClientId: !!this.oauthConfig?.clientId
            });
            userIds.forEach(id => this.profileImageCache.set(id, ''));
            return;
        }

        const params = new URLSearchParams();
        userIds.forEach(id => params.append('id', id));

        const url = `https://api.twitch.tv/helix/users?${params}`;

        try {
            const response = await fetch(url, {
                headers: {
                    'Client-ID': this.oauthConfig.clientId,
                    'Authorization': `Bearer ${this.oauthConfig.accessToken}`
                }
            });

            if (!response.ok) {
                console.warn(`[Twitch] Profile fetch failed (${response.status}) — check token validity`);
                // Cache as empty to prevent infinite retry
                userIds.forEach(id => this.profileImageCache.set(id, ''));
                return;
            }

            const data = await response.json();
            if (data.data) {
                data.data.forEach(user => {
                    const url = user.profile_image_url || '';
                    this.profileImageCache.set(user.id, url);
                    if (this.onProfileUpdate) this.onProfileUpdate(user.id, url);
                });
            }

            userIds.forEach(id => {
                if (!this.profileImageCache.has(id)) {
                    this.profileImageCache.set(id, '');
                }
            });
        } catch (err) {
            console.error('Twitch profile fetch error:', err);
            userIds.forEach(id => {
                if (!this.profileImageCache.has(id)) {
                    this.profileImageCache.set(id, '');
                }
            });
        }
    }

    // Test connection without joining a channel - validates OAuth or anonymous access
    testConnection() {
        return new Promise((resolve) => {
            let testSocket = null;
            let resolved = false;
            const timeout = setTimeout(() => {
                if (!resolved) {
                    resolved = true;
                    const state = testSocket ? testSocket.readyState : 'N/A';
                    console.error(`[Twitch] Test connection timeout (socket state: ${state})`);
                    if (testSocket) testSocket.close();
                    resolve({ success: false, message: `Connection timeout (socket state: ${state})` });
                }
            }, 10000);

            const cleanup = () => {
                if (testSocket) {
                    testSocket.onopen = null;
                    testSocket.onmessage = null;
                    testSocket.onerror = null;
                    testSocket.onclose = null;
                    testSocket.close();
                    testSocket = null;
                }
                clearTimeout(timeout);
            };

            let username, password;
            
            if (this.oauthConfig && this.oauthConfig.enabled && this.oauthConfig.accessToken && this.oauthConfig.username) {
                username = this.oauthConfig.username;
                password = `oauth:${this.oauthConfig.accessToken}`;
                console.log(`[Twitch] Test connection as "${username}" (clientId: ${this.oauthConfig.clientId ? this.oauthConfig.clientId.substring(0, 6) + '...' : 'MISSING'})`);
            } else {
                const justinfanId = Math.floor(10000 + Math.random() * 89999);
                username = `justinfan${justinfanId}`;
                password = 'SCHMOOPIE';
                console.log(`[Twitch] Test connection as anonymous ${username}`);
            }

            try {
                testSocket = new WebSocket('wss://irc-ws.chat.twitch.tv:443');

                testSocket.onopen = () => {
                    console.log('[Twitch] Test socket opened, requesting capabilities...');
                    if (testSocket.readyState !== WebSocket.OPEN) {
                        console.error(`[Twitch] Test socket not OPEN, state: ${testSocket.readyState}`);
                    }
                    testSocket.send('CAP REQ :twitch.tv/tags twitch.tv/commands twitch.tv/membership');
                };

                testSocket.onmessage = (event) => {
                    const data = event.data;
                    const preview = typeof data === 'string' ? data.substring(0, 200) : String(data).substring(0, 200);

                    // Handle CAP negotiation before auth
                    if (data.includes('CAP * ACK') || data.includes('CAP * NAK')) {
                        console.log('[Twitch] Test socket capabilities negotiated, sending auth...');
                        testSocket.send('CAP END');
                        testSocket.send(`PASS ${password}`);
                        testSocket.send(`NICK ${username}`);
                        // Strip CAP line and check for auth response in same frame
                        const rest = data.split('\r\n').filter(l => l && !l.includes('CAP *')).join('\r\n');
                        if (rest) {
                            if (rest.includes('001') || rest.includes('Welcome') || rest.includes('Logged in')) {
                                if (!resolved) { resolved = true; cleanup(); console.log('[Twitch] Test connection: authenticated successfully'); resolve({ success: true, message: 'OAuth valid' }); }
                            } else if (rest.includes('login authentication failed') || rest.includes('Login authentication failed') || rest.includes('Login unsuccessful') || rest.includes('Invalid') || rest.includes('401') || rest.includes('403')) {
                                if (!resolved) { resolved = true; cleanup(); console.warn('[Twitch] Test connection: authentication failed'); resolve({ success: false, message: 'Invalid OAuth credentials' }); }
                            }
                        }
                        return;
                    }

                    // If first message is not CAP-related, auth directly
                    if (!data.includes('CAP *')) {
                        testSocket.send(`PASS ${password}`);
                        testSocket.send(`NICK ${username}`);
                    }

                    if (data.includes('001') || data.includes('Welcome') || data.includes('Logged in')) {
                        if (!resolved) {
                            resolved = true;
                            cleanup();
                            console.log('[Twitch] Test connection: authenticated successfully');
                            resolve({ success: true, message: 'OAuth valid' });
                        }
                    } else if (data.includes('login authentication failed') || data.includes('Login authentication failed') || data.includes('Login unsuccessful') || data.includes('Invalid') || data.includes('401') || data.includes('403')) {
                        if (!resolved) {
                            resolved = true;
                            cleanup();
                            console.warn('[Twitch] Test connection: authentication failed');
                            resolve({ success: false, message: 'Invalid OAuth credentials' });
                        }
                    } else if (data.includes('PING')) {
                        testSocket.send('PONG :tmi.twitch.tv');
                    } else {
                        console.log(`[Twitch] Test socket recv: ${preview}`);
                    }
                };

                testSocket.onerror = (error) => {
                    if (!resolved) {
                        resolved = true;
                        cleanup();
                        console.error('[Twitch] Test connection: WebSocket error', error);
                        resolve({ success: false, message: 'Connection error' });
                    }
                };

                testSocket.onclose = () => {
                    if (!resolved) {
                        resolved = true;
                        cleanup();
                        resolve({ success: false, message: 'Connection closed unexpectedly' });
                    }
                };
            } catch (err) {
                if (!resolved) {
                    resolved = true;
                    cleanup();
                    resolve({ success: false, message: 'Failed to create connection' });
                }
            }
        });
    }

    // Resolve a channel login (e.g. the connected channel) to its numeric user id
    // via the Helix users endpoint. Cached for the lifetime of the connector.
    async getBroadcasterId(login) {
        const channel = (login || this.channel || '').trim().toLowerCase();
        if (!channel) return null;
        if (this._broadcasterId && this._broadcasterLogin === channel) return this._broadcasterId;
        if (!this.oauthConfig?.accessToken || !this.oauthConfig?.clientId) {
            console.warn('[Twitch] Cannot resolve broadcaster id — missing OAuth config');
            return null;
        }
        try {
            const url = `https://api.twitch.tv/helix/users?login=${encodeURIComponent(channel)}`;
            const resp = await fetch(url, {
                headers: {
                    'Client-ID': this.oauthConfig.clientId,
                    'Authorization': `Bearer ${this.oauthConfig.accessToken}`
                }
            });
            if (!resp.ok) {
                console.error(`[Twitch] Broadcaster id lookup failed (${resp.status})`);
                return null;
            }
            const data = await resp.json();
            const id = data?.data?.[0]?.id || null;
            if (id) {
                this._broadcasterId = id;
                this._broadcasterLogin = channel;
            }
            return id;
        } catch (err) {
            console.error('[Twitch] Broadcaster id lookup error:', err);
            return null;
        }
    }

    // Moderate a user in the connected channel.
    //   userId:   target user id to ban/timeout
    //   duration: seconds; omit/0 for a permanent ban, >0 for a timeout
    //   reason:   optional moderation reason
    // Returns { success, message }.
    async banUser({ userId, duration = 0, reason = '' }) {
        if (!this.oauthConfig?.accessToken || !this.oauthConfig?.clientId) {
            return { success: false, message: 'Twitch OAuth required for moderation' };
        }
        if (!this.moderatorId) {
            return { success: false, message: 'Moderator id unavailable — re-authorize Twitch' };
        }
        if (!userId) {
            return { success: false, message: 'Target user id not found' };
        }
        if (!this.channel) {
            return { success: false, message: 'Not connected to a channel' };
        }

        const broadcasterId = await this.getBroadcasterId(this.channel);
        if (!broadcasterId) {
            return { success: false, message: `Could not resolve broadcaster id for #${this.channel}` };
        }

        const url = `https://api.twitch.tv/helix/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${this.moderatorId}`;
        const body = {
            data: {
                user_id: String(userId),
                reason: reason
            }
        };
        if (duration && duration > 0) {
            body.data.duration = Math.floor(duration);
        }

        try {
            const resp = await fetch(url, {
                method: 'POST',
                headers: {
                    'Client-ID': this.oauthConfig.clientId,
                    'Authorization': `Bearer ${this.oauthConfig.accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(body)
            });
            if (resp.ok) {
                const action = (duration && duration > 0) ? `Timed out user ${userId}` : `Banned user ${userId}`;
                return { success: true, message: action };
            }
            const errBody = await resp.json().catch(() => ({}));
            const msg = errBody?.message || `Twitch moderation failed (${resp.status})`;
            console.error('[Twitch] banUser failed:', resp.status, errBody);
            return { success: false, message: msg };
        } catch (err) {
            console.error('[Twitch] banUser error:', err);
            return { success: false, message: 'Network error during moderation' };
        }
    }

    sendMessage(message) {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
            console.error('[Twitch] Cannot send message: WebSocket not open');
            return false;
        }
        if (!this.channel) {
            console.error('[Twitch] Cannot send message: Not joined to any channel');
            return false;
        }
        if (!this.isOAuthSession) {
            console.warn('[Twitch] Cannot send message: connected anonymously, OAuth required');
            return false;
        }
        if (!this.oauthConfig?.accessToken) {
            console.warn('[Twitch] Cannot send message: OAuth access token missing');
            return false;
        }
        
        console.log(`[Twitch] Sending message to #${this.channel}: "${message}"`);
        this.socket.send(`PRIVMSG #${this.channel} :${message}`);
        return true;
    }
}

window.TwitchConnector = TwitchConnector;
