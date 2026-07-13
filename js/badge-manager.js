class BadgeManager {
    constructor() {
        this.twitchBadgeCache = new Map();
        // Twitch global badge sets (moderator, vip, etc.) — identical across
        // channels, so cached once and reused for both Twitch and YouTube rows.
        this.globalTwitchBadges = new Map();
        this.fetchedChannels = new Set();
        this.noCredsChannels = new Set();
        this.youtubeBadgeUrl = null;
        this.pendingFetches = new Map();
        // Toggle verbose badge diagnostics from the console:
        //   badgeManager.debug = true
        this.debug = false;
    }

    // Dump the cached badge sets for a channel (or all channels) to the console,
    // showing each subscriber tier's parsed month threshold. Call from devtools:
    //   badgeManager.debugTwitchBadges()            // all cached channels
    //   badgeManager.debugTwitchBadges('123456789') // one broadcaster id
    debugTwitchBadges(broadcasterId) {
        const ids = broadcasterId ? [broadcasterId] : [...this.twitchBadgeCache.keys()];
        if (ids.length === 0) {
            console.log('[Badges][debug] no channels cached yet');
            return;
        }
        for (const id of ids) {
            const map = this.twitchBadgeCache.get(id);
            if (!map) { console.log(`[Badges][debug] ${id}: not cached`); continue; }
            const subs = [];
            const others = [];
            for (const key of map.keys()) {
                if (key.startsWith('subscriber/') || key.startsWith('founder/')) {
                    const data = map.get(key);
                    subs.push({
                        key,
                        threshold: this._badgeThreshold(key, data),
                        title: data.title,
                        description: data.description,
                        base: this._isBaseSubBadge(data)
                    });
                } else if (!key.includes('/')) {
                    // skip bare backward-compat aliases in the summary
                } else {
                    others.push(key);
                }
            }
            subs.sort((a, b) => (a.threshold ?? 999) - (b.threshold ?? 999));
            console.log(`[Badges][debug] channel ${id} — ${subs.length} sub tiers, ${others.length} other sets`);
            console.table(subs);
        }
    }

    // Explain which badge would be chosen for a given IRC badges string.
    //   badgeManager.explainTwitchBadge('123', 'subscriber/2', 2)
    explainTwitchBadge(broadcasterId, badgesStr, subscriberMonths) {
        const prev = this.debug;
        this.debug = true;
        console.log('[Badges][debug] explain', { broadcasterId, badgesStr, subscriberMonths });
        const result = this.getTwitchBadge(broadcasterId, badgesStr, subscriberMonths);
        console.log('[Badges][debug] result:', result);
        this.debug = prev;
        return result;
    }

    static get YOUTUBE_MEMBER_BADGE() {
        return { url: 'assets/yt-member-badge.svg', title: 'YouTube Member' };
    }

    static get TWITCH_SUB_BADGE() {
        return { url: 'assets/twitch-sub-badge.svg', title: 'Twitch Subscriber' };
    }

    _isBaseSubBadge(data) {
        if (!data) return false;
        const titleMonths = this._extractMonths(data.title);
        const descMonths = this._extractMonths(data.description);
        return titleMonths < 0 && descMonths < 0;
    }


    async fetchYouTubeBadges(channelId) {
        // No-op. We use the local assets/yt-member-badge.svg for member badges
        // to avoid using the channel owner's profile picture as a member badge.
    }

    // Look up a cached Twitch global badge by set id (e.g. 'moderator', 'vip').
    // Returns null until a Twitch channel has been fetched at least once.
    getGlobalTwitchBadge(setId, version) {
        if (!this.globalTwitchBadges.size) return null;
        let data = version != null ? this.globalTwitchBadges.get(`${setId}/${version}`) : null;
        if (!data) {
            for (const [key, val] of this.globalTwitchBadges) {
                if (key.startsWith(setId + '/')) { data = val; break; }
            }
        }
        return this._resolveBadge(data);
    }

    async fetchTwitchBadges(broadcasterId, oauthConfig) {
        if (!broadcasterId) return;
        const key = `twitch-${broadcasterId}`;
        if (this.fetchedChannels.has(key) || this.noCredsChannels.has(key)) return;

        const clientId = oauthConfig?.clientId || 'kglnjg8bthvpwc56vm1a4q4ouxzoxb';
        if (!clientId) {
            console.log('[Badges] No client ID available');
            this.noCredsChannels.add(key);
            return;
        }

        // Deduplicate concurrent fetches for the same channel
        if (this.pendingFetches.has(broadcasterId)) {
            await this.pendingFetches.get(broadcasterId);
            return;
        }

        const promise = (async () => {
            try {
                // Build header attempts: Bearer token first, then Client-ID only
                const attempts = [];
                if (oauthConfig?.accessToken) {
                    attempts.push({
                        'Client-ID': clientId,
                        'Authorization': `Bearer ${oauthConfig.accessToken}`
                    });
                }
                attempts.push({ 'Client-ID': clientId });

                for (const headers of attempts) {
                    try {
                        console.log(`[Badges] Fetching for ${broadcasterId} (auth: ${!!headers.Authorization})`);
                        const [globalResp, channelResp] = await Promise.all([
                            fetch(`https://api.twitch.tv/helix/chat/badges/global`, { headers }),
                            fetch(`https://api.twitch.tv/helix/chat/badges?broadcaster_id=${broadcasterId}`, { headers })
                        ]);
                        console.log(`[Badges] global status=${globalResp.status}, channel status=${channelResp.status}`);

                        const badgeMap = new Map();

                        // Load global first, then channel — channel designs take precedence
                        if (globalResp.ok) {
                            const globalData = await globalResp.json();
                            if (this.debug) console.log('[Badges] global data:', JSON.stringify(globalData));
                            if (globalData.data) {
                                for (const badgeSet of globalData.data) {
                                    this._addBadgeSet(badgeMap, badgeSet);
                                    this._addBadgeSet(this.globalTwitchBadges, badgeSet);
                                }
                            }
                        } else {
                            const errText = await globalResp.text();
                            console.log('[Badges] global resp not ok:', errText);
                        }

                        let channelOk = false;
                        if (channelResp.ok) {
                            channelOk = true;
                            const channelData = await channelResp.json();
                            if (this.debug) console.log('[Badges] channel data:', JSON.stringify(channelData));
                            if (channelData.data) {
                                for (const badgeSet of channelData.data) {
                                    this._addBadgeSet(badgeMap, badgeSet);
                                }
                            }
                        } else {
                            const errText = await channelResp.text();
                            console.log('[Badges] channel resp not ok:', errText);
                        }

                        if (channelOk || badgeMap.size > 0) {
                            console.log('[Badges] cache keys for', broadcasterId, ':', [...badgeMap.keys()]);
                            this.twitchBadgeCache.set(broadcasterId, badgeMap);
                            this.fetchedChannels.add(key);
                            return;
                        }
                        // Failed, try next auth method
                    } catch (e) {
                        console.log('[Badges] fetch error:', e);
                    }
                }

                // All attempts failed
                this.fetchedChannels.delete(key);
                this.noCredsChannels.add(key);
                console.log('[Badges] All badge fetch attempts failed for', broadcasterId);
            } finally {
                this.pendingFetches.delete(broadcasterId);
            }
        })();

        this.pendingFetches.set(broadcasterId, promise);
        await promise;
    }

    async fetchTwitchBadgeForSubscriber(broadcasterId, oauthConfig) {
        if (!broadcasterId) return null;
        const clientId = oauthConfig?.clientId || 'kglnjg8bthvpwc56vm1a4q4ouxzoxb';
        // Try with Bearer token first, then fall back to Client-ID only
        const attempts = [];
        if (oauthConfig?.accessToken) {
            attempts.push({
                'Client-ID': clientId,
                'Authorization': `Bearer ${oauthConfig.accessToken}`
            });
        }
        // Always try Client-ID only as fallback (works for some public endpoints)
        attempts.push({ 'Client-ID': clientId });

        for (const headers of attempts) {
            try {
                const resp = await fetch(`https://api.twitch.tv/helix/chat/badges?broadcaster_id=${broadcasterId}`, { headers });
                console.log('[Badges] subscriber fetch:', resp.status, 'auth:', !!headers.Authorization);
                if (!resp.ok) {
                    const errText = await resp.text();
                    console.log('[Badges] subscriber fetch failed:', resp.status, errText);
                    continue;
                }
                const data = await resp.json();
                if (!data.data) continue;
                for (const badgeSet of data.data) {
                    if (badgeSet.set_id === 'subscriber' || badgeSet.set_id === 'founder') {
                        const versions = badgeSet.versions;
                        const best = versions[versions.length - 1] || versions[0];
                        if (best) {
                            const url = best.image_url_4x || best.image_url_2x || best.image_url_1x;
                            if (url) {
                                console.log('[Badges] subscriber badge found:', best.title, url);
                                return { url, title: best.title || 'Subscriber', description: best.description || '' };
                            }
                        }
                    }
                }
            } catch (e) {
                console.log('[Badges] subscriber-specific fetch error:', e);
            }
        }
        return null;
    }

    _addBadgeSet(badgeMap, badgeSet) {
        for (const version of badgeSet.versions) {
            const entry = {
                set_id: badgeSet.set_id,
                id: version.id,
                image_url_1x: version.image_url_1x,
                image_url_2x: version.image_url_2x,
                image_url_4x: version.image_url_4x,
                title: version.title,
                description: version.description
            };
            badgeMap.set(`${badgeSet.set_id}/${version.id}`, entry);
            // Also store with bare version id for backward compat lookups
            if (badgeSet.set_id === 'subscriber' || badgeSet.set_id === 'bits') {
                badgeMap.set(version.id, entry);
            }
        }
    }

    _extractMonths(text) {
        if (!text) return -1;
        const m = text.match(/(\d+(?:\.\d+)?)\s*-?\s*(?:month|year)/i);
        if (!m) return -1;
        const val = parseFloat(m[1]);
        if (text.toLowerCase().includes('year')) return Math.round(val * 12);
        return Math.round(val);
    }

    // Determine the month "threshold" a subscriber badge version represents.
    // Twitch subscriber badge versions are keyed by their tenure tier (the
    // version id is usually the month count: 0,1,2,3,6,9,12,...). We prefer the
    // months parsed from the title/description, then fall back to the numeric
    // version id when it looks like a plausible month value.
    _badgeThreshold(key, data) {
        const titleMonths = this._extractMonths(data && data.title);
        if (titleMonths > 0) return titleMonths;
        const descMonths = this._extractMonths(data && data.description);
        if (descMonths > 0) return descMonths;
        const verNum = parseInt(key.split('/')[1], 10);
        if (!isNaN(verNum)) {
            // Tier 2/3 badge version ids are encoded as tier*1000 + months
            // (e.g. 2000 = tier2 base, 2006 = tier2/6mo, 3003 = tier3/3mo).
            const months = verNum >= 1000 ? verNum % 1000 : verNum;
            if (months >= 0 && months <= 500) return months;
        }
        return null;
    }

    // Which subscriber tier a badge version id represents (1, 2 or 3).
    // Tier 2/3 ids are encoded as tier*1000 + months; tier 1 uses the raw month.
    _tierFromVersion(version) {
        const n = parseInt(version, 10);
        if (isNaN(n)) return 1;
        return n >= 1000 ? Math.floor(n / 1000) : 1;
    }

    _findClosestSubscriberBadge(badgeMap, requestedVersion, subscriberMonths) {
        const requestedNum = parseInt(requestedVersion, 10);
        // If we have actual subscriber months, use those for matching. When we
        // only have the version id, decode months from any tier prefix.
        const requestedMonths = isNaN(requestedNum) ? 0 : (requestedNum >= 1000 ? requestedNum % 1000 : requestedNum);
        const matchMonths = subscriberMonths > 0 ? subscriberMonths : requestedMonths;
        const requestedTier = this._tierFromVersion(requestedVersion);

        // Collect every subscriber/founder badge together with its month threshold.
        const allTiers = [];
        for (const key of badgeMap.keys()) {
            if (!key.startsWith('subscriber/') && !key.startsWith('founder/')) continue;
            const data = badgeMap.get(key);
            if (!data) continue;
            const threshold = this._badgeThreshold(key, data);
            if (threshold === null) continue;
            allTiers.push({ key, data, threshold, tier: this._tierFromVersion(key.split('/')[1]) });
        }

        // Only compare against badges from the subscriber's own tier. Fall back
        // to all tiers when that tier has no matching designs.
        let tiers = allTiers.filter(t => t.tier === requestedTier);
        if (tiers.length === 0) tiers = allTiers;

        if (this.debug) {
            console.log('[Badges] _findClosestSubscriberBadge requested:', requestedVersion,
                'tier:', requestedTier, 'months:', subscriberMonths, 'matchMonths:', matchMonths,
                'tiers:', tiers.map(t => `${t.key}=${t.threshold}m`).join(', '));
        }

        // Twitch rule: show the highest tier whose threshold is <= the user's
        // cumulative months. If the user is below every tier, show the lowest.
        let best = null;
        const eligible = tiers.filter(t => t.threshold <= matchMonths);
        if (eligible.length > 0) {
            best = eligible.reduce((a, b) => (b.threshold > a.threshold ? b : a));
        } else if (tiers.length > 0) {
            best = tiers.reduce((a, b) => (b.threshold < a.threshold ? b : a));
        }

        if (this.debug) {
            console.log('[Badges] _findClosestSubscriberBadge best:', best ? `${best.key} (${best.threshold}m)` : 'null');
        }

        if (best) {
            const data = best.data;
            if (data) {
                return {
                    url: data.image_url_4x || data.image_url_2x || data.image_url_1x,
                    title: data.title,
                    description: data.description
                };
            }
        }

        // Absolute last resort: any subscriber badge
        for (const key of badgeMap.keys()) {
            if (key.startsWith('subscriber/') || key.startsWith('founder/')) {
                const data = badgeMap.get(key);
                if (data) {
                    return {
                        url: data.image_url_4x || data.image_url_2x || data.image_url_1x,
                        title: data.title,
                        description: data.description
                    };
                }
            }
        }
        return null;
    }

    _resolveBadge(data) {
        if (!data) return null;
        return {
            url: data.image_url_4x || data.image_url_2x || data.image_url_1x,
            title: data.title,
            description: data.description
        };
    }

    getTwitchBadgeByKey(broadcasterId, badgeKey, subscriberMonths) {
        if (!broadcasterId || !badgeKey) return null;
        const badgeMap = this.twitchBadgeCache.get(broadcasterId);
        if (!badgeMap) return null;

        const [name, version] = badgeKey.split('/');
        let badgeData = badgeMap.get(badgeKey);

        if (this.debug && (name === 'subscriber' || name === 'founder')) {
            console.log('[Badges][debug] getTwitchBadgeByKey', badgeKey,
                'exactMatch:', !!badgeData,
                badgeData ? `(title="${badgeData.title}", base=${this._isBaseSubBadge(badgeData)})` : '',
                'subscriberMonths:', subscriberMonths);
        }

        // Twitch already picks the correct badge version for the user's tenure and
        // sends it in the IRC "badges" tag, so an exact match is authoritative —
        // even when its title lacks a month (e.g. a channel's custom new-sub badge
        // on subscriber/0). Only fall back to closest-match when the exact version
        // isn't in the cache.
        if (!badgeData && (name === 'subscriber' || name === 'founder')) {
            const result = this._findClosestSubscriberBadge(badgeMap, version, subscriberMonths || 0);
            if (result) return result;
            // Last resort: any subscriber/founder badge in cache
            for (const key of badgeMap.keys()) {
                if (key.startsWith(name + '/')) {
                    const fallback = this._resolveBadge(badgeMap.get(key));
                    if (fallback) return fallback;
                }
            }
            return null;
        }

        // Non-subscriber badges (moderator, vip, broadcaster, etc.) live in the
        // global Twitch badge set, not the per-channel cache. Fall back to global.
        if (!badgeData) {
            const globalHit = this.getGlobalTwitchBadge(name, version);
            if (globalHit) return globalHit;
        }

        return this._resolveBadge(badgeData);
    }

    getTwitchBadge(broadcasterId, badgesStr, subscriberMonths) {
        if (!broadcasterId || !badgesStr) return null;
        // Try each badge entry, return first subscriber/founder match
        for (const entry of badgesStr.split(',')) {
            const [name] = entry.split('/');
            if (name === 'subscriber' || name === 'founder') {
                const result = this.getTwitchBadgeByKey(broadcasterId, entry, subscriberMonths);
                if (result) return result;
            }
        }
        return null;
    }

    getTwitchBitsBadge(broadcasterId, badgesStr) {
        if (!broadcasterId || !badgesStr) return null;
        const badges = badgesStr.split(',');
        for (const badge of badges) {
            const [name, version] = badge.split('/');
            if (name === 'bits' && version !== undefined) {
                return this.getTwitchBadgeByKey(broadcasterId, badge);
            }
        }
        return null;
    }

    getYoutubeBadge() {
        if (this.youtubeBadgeUrl) {
            return { url: this.youtubeBadgeUrl, title: 'Channel Member' };
        }
        return { url: BadgeManager.YOUTUBE_MEMBER_BADGE.url, title: BadgeManager.YOUTUBE_MEMBER_BADGE.title };
    }

    getModBadge() {
        // Use the real Twitch global moderator badge only. Returns null until the
        // global badge set has been fetched (no bundled fallback badge).
        return this.getGlobalTwitchBadge('moderator', '1') || this.getGlobalTwitchBadge('moderator');
    }

    clearCache() {
        this.twitchBadgeCache.clear();
        this.globalTwitchBadges.clear();
        this.fetchedChannels.clear();
        this.noCredsChannels.clear();
        this.youtubeBadgeUrl = null;
    }

    clearChannelCache(platform, channelId) {
        if (platform === 'twitch') {
            this.twitchBadgeCache.delete(channelId);
            this.fetchedChannels.delete(`twitch-${channelId}`);
            this.noCredsChannels.delete(`twitch-${channelId}`);
        } else if (platform === 'youtube') {
            this.youtubeBadgeUrl = null;
        }
    }

    retryNoCredsChannels() {
        this.noCredsChannels.clear();
    }
}

window.BadgeManager = BadgeManager;
