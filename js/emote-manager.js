// Emote Manager - Handles BTTV, FFZ, 7TV, and Twitch native emotes

// Global escapeHtml — must be available before EmoteManager is used
function escapeHtml(text) {
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
    return text.replace(/[&<>"']/g, c => map[c]);
}

class EmoteManager {
    constructor() {
        // Global cache: emote code → { url, source, width, height }
        this.cache = new Map();
        // Track which channels we've already fetched emotes for
        this.fetchedChannels = new Set();
        // Debounce timer for channel fetches
        this.fetchTimers = new Map();
        // Emote size setting (em units, default 1.4)
        this.emoteSize = 1.4;
    }

    setEmoteSize(size) {
        this.emoteSize = size;
    }

    // ── Fetch orchestrator ────────────────────────────────────────────

    fetchChannelEmotes(channelId, platform = 'twitch') {
        const key = `${platform}-${channelId}`;
        if (!channelId || this.fetchedChannels.has(key)) return;
        this.fetchedChannels.add(key);

        if (platform === 'twitch') {
            // Fetch all sources in parallel, don't block
            Promise.allSettled([
                this.fetchBttvEmotes(channelId, 'twitch'),
                this.fetchFFZEmotes(channelId),
                this.fetch7tvEmotes(channelId, 'twitch')
            ]).then(() => {
                console.log(`[EmoteManager] Loaded Twitch emotes for channel ${channelId}, cache size: ${this.cache.size}`);
            });
        } else if (platform === 'youtube') {
            Promise.allSettled([
                this.fetchBttvEmotes(channelId, 'youtube'),
                this.fetch7tvEmotes(channelId, 'youtube')
            ]).then(() => {
                console.log(`[EmoteManager] Loaded YouTube emotes for channel ${channelId}, cache size: ${this.cache.size}`);
            });
        }
    }

    // ── BetterTTV ─────────────────────────────────────────────────────

    async fetchBttvEmotes(channelId, platform = 'twitch') {
        try {
            // Channel emotes (new endpoint: /cached/users/{platform}/{id})
            const chanResp = await fetch(`https://api.betterttv.net/3/cached/users/${platform}/${channelId}`);
            if (chanResp.ok) {
                const chanData = await chanResp.json();
                if (Array.isArray(chanData.channelEmotes)) {
                    chanData.channelEmotes.forEach(e => this.setBttvEmote(e.code, e.id, e.imageType));
                }
                if (Array.isArray(chanData.sharedEmotes)) {
                    chanData.sharedEmotes.forEach(e => this.setBttvEmote(e.code, e.id, e.imageType));
                }
            }

            // Global emotes (corrected endpoint)
            const globalResp = await fetch('https://api.betterttv.net/3/cached/emotes/global');
            if (globalResp.ok) {
                const globalData = await globalResp.json();
                if (Array.isArray(globalData)) {
                    globalData.forEach(e => this.setBttvEmote(e.code, e.id, e.imageType));
                }
            }
        } catch (err) {
            console.warn('[EmoteManager] BTTV fetch error:', err);
        }
    }

    setBttvEmote(code, id, type) {
        if (!code || !id) return;
        if (!this.cache.has(code)) {
            this.cache.set(code, {
                url: `https://cdn.betterttv.net/emote/${id}/3x.${type || 'png'}`,
                source: 'bttv',
                width: 28,
                height: 28
            });
        }
    }

    // ── FrankerFaceZ ──────────────────────────────────────────────────

    async fetchFFZEmotes(channelId) {
        try {
            // Correct FFZ v1 endpoint for channel emotes: /v1/room/id/{twitchId}
            const resp = await fetch(`https://api.frankerfacez.com/v1/room/id/${channelId}`);
            if (!resp.ok) return;
            const data = await resp.json();

            const setIds = [];

            // Primary: get set ID from room.set
            if (data.room && data.room.set) {
                setIds.push(data.room.set);
            }

            // Also check sets that might be default
            if (data.default_sets && Array.isArray(data.default_sets)) {
                setIds.push(...data.default_sets);
            }

            // Look up each set ID in the sets map
            if (data.sets) {
                for (const setId of setIds) {
                    const set = data.sets[setId];
                    if (set && Array.isArray(set.emoticons)) {
                        set.emoticons.forEach(e => this.setFFZEmote(e));
                    }
                }

                // If no set was found via ID, iterate all sets as fallback
                if (setIds.length === 0 || setIds.every(id => !data.sets[id])) {
                    Object.values(data.sets).forEach(set => {
                        if (set && Array.isArray(set.emoticons)) {
                            set.emoticons.forEach(e => this.setFFZEmote(e));
                        }
                    });
                }
            }
        } catch (err) {
            console.warn('[EmoteManager] FFZ fetch error:', err);
        }
    }

    setFFZEmote(e) {
        if (!e || !e.name) return;
        // FFZ provides multiple sizes in urls object
        const url = (e.urls && e.urls['4']) || (e.urls && e.urls['2']) || (e.urls && e.urls['1']) || '';
        if (!url) return;
        if (!this.cache.has(e.name)) {
            this.cache.set(e.name, {
                url: url,
                source: 'ffz',
                width: e.width || 28,
                height: e.height || 28
            });
        }
    }

    // ── 7TV ───────────────────────────────────────────────────────────

    async fetch7tvEmotes(channelId, platform = 'twitch') {
        try {
            const resp = await fetch(`https://7tv.io/v3/users/${platform}/${channelId}`);
            if (!resp.ok) return;
            const data = await resp.json();

            if (data.emote_set && Array.isArray(data.emote_set.emotes)) {
                data.emote_set.emotes.forEach(e => this.set7tvEmote(e));
            }
        } catch (err) {
            console.warn('[EmoteManager] 7TV fetch error:', err);
        }
    }

    set7tvEmote(e) {
        if (!e || !e.name) return;
        // 7TV uses animated property and host URL
        const host = e.host;
        if (!host || !host.url) return;
        // Use the 2x or 1x URL
        let url = host.url;
        if (host.files && host.files.length > 0) {
            const file2x = host.files.find(f => f.size === 4) || host.files.find(f => f.size === 2) || host.files.find(f => f.size === 1);
            if (file2x && file2x.url) {
                url = `https:${host.url}/${file2x.name}`;
            } else {
                url = `https:${host.url}/${host.files[0].name}`;
            }
        }
        if (!this.cache.has(e.name)) {
            this.cache.set(e.name, {
                url: url,
                source: '7tv',
                width: 28,
                height: 28
            });
        }
    }

    // ── Twitch native emotes (position-based) ─────────────────────────

    parseTwitchEmoteTag(emotesTag) {
        if (!emotesTag) return [];
        const emotes = [];
        const parts = emotesTag.split('/');
        for (const part of parts) {
            const colonIdx = part.indexOf(':');
            if (colonIdx === -1) continue;
            const id = part.substring(0, colonIdx);
            const ranges = part.substring(colonIdx + 1).split(',');
            for (const range of ranges) {
                const dashIdx = range.indexOf('-');
                if (dashIdx === -1) continue;
                const start = parseInt(range.substring(0, dashIdx));
                const end = parseInt(range.substring(dashIdx + 1));
                if (!isNaN(start) && !isNaN(end)) {
                    emotes.push({ id, start, end });
                }
            }
        }
        return emotes;
    }

    getTwitchEmoteUrl(emoteId) {
        return `https://static-cdn.jtvnw.net/emoticons/v2/${emoteId}/default/dark/4.0`;
    }

    // ── Message rendering ─────────────────────────────────────────────

    renderMessage(text, twitchEmotesTag) {
        if (!text) return '';

        // Phase 1: If Twitch emotes tag exists, use position-based replacement
        if (twitchEmotesTag) {
            return this.renderWithPositions(text, twitchEmotesTag);
        }

        // Phase 2: Regex-based replacement for BTTV/FFZ/7TV codes
        return this.renderWithRegex(text);
    }

    renderWithPositions(text, emotesTag) {
        const twitchEmotes = this.parseTwitchEmoteTag(emotesTag);

        // Build list of all emote replacements (Twitch + cached third-party)
        const replacements = [];

        for (const emote of twitchEmotes) {
            const code = text.substring(emote.start, emote.end + 1);
            replacements.push({
                start: emote.start,
                end: emote.end + 1,
                img: this.makeImgTag(this.getTwitchEmoteUrl(emote.id), code, 'twitch')
            });
        }

        // Also check for third-party emote codes in the text
        this.addRegexReplacements(text, replacements);

        // Sort by start position descending (replace from end to preserve indices)
        replacements.sort((a, b) => b.start - a.start);

        // Apply replacements using array join (avoids O(N^2) string concatenation)
        const parts = [];
        let lastIndex = text.length;
        for (const r of replacements) {
            parts.push(text.substring(r.end, lastIndex));
            parts.push(r.img);
            lastIndex = r.start;
        }
        parts.push(text.substring(0, lastIndex));
        parts.reverse();

        // Escape any remaining HTML in non-emote parts
        return this.escapeExceptImgs(parts.join(''));
    }

    renderWithRegex(text) {
        const replacements = [];
        this.addRegexReplacements(text, replacements);

        if (replacements.length === 0) {
            return escapeHtml(text);
        }

        // Sort by start position descending
        replacements.sort((a, b) => b.start - a.start);

        // Apply replacements using array join
        const parts = [];
        let lastIndex = text.length;
        for (const r of replacements) {
            parts.push(text.substring(r.end, lastIndex));
            parts.push(r.img);
            lastIndex = r.start;
        }
        parts.push(text.substring(0, lastIndex));
        parts.reverse();

        return this.escapeExceptImgs(parts.join(''));
    }

    addRegexReplacements(text, replacements) {
        if (this.cache.size === 0) return;
        // Match word characters (emote codes are typically alphanumeric + underscores)
        const regex = /([A-Za-z0-9_]{2,30})/g;
        let match;
        while ((match = regex.exec(text)) !== null) {
            const code = match[1];
            const cached = this.cache.get(code);
            if (cached) {
                replacements.push({
                    start: match.index,
                    end: match.index + match[0].length,
                    img: this.makeImgTag(cached.url, code, cached.source)
                });
            }
        }
    }

    makeImgTag(url, alt, source) {
        const sizeStyle = `height:${this.emoteSize}em;width:auto`;
        return `<img class="chat-emote chat-emote-${source}" src="${url}" alt="${escapeHtml(alt)}" title="${escapeHtml(alt)}" style="${sizeStyle}" loading="lazy"/>`;
    }

    escapeExceptImgs(html) {
        if (!html.includes('<img')) return escapeHtml(html);
        const parts = html.split(/(<img[^>]*>)/gi);
        return parts.map(part => {
            if (part.match(/^<img/i)) return part;
            return escapeHtml(part);
        }).join('');
    }
}
