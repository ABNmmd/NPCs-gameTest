/**
 * AIClient - HTTP client for the FastAPI AI backend.
 * Handles calls to /api/npc/react and /api/world/tick.
 */
export class AIClient {
    constructor(baseUrl = 'http://localhost:8000') {
        this._baseUrl = baseUrl.replace(/\/+$/, '');
        this._timeout = 30000; // 30s default
    }

    /** Update base URL at runtime */
    setBaseUrl(url) {
        this._baseUrl = url.replace(/\/+$/, '');
    }

    getBaseUrl() {
        return this._baseUrl;
    }

    /**
     * POST /api/npc/react — Player talks to an NPC.
     * @param {Object} npcData - Full NPC payload:
     *   { npc_id, npc_identity, voice_id, memory, trust_score, emotion,
     *     world_state, recent_events, conversation_history }
     * @returns {Promise<Object>} { dialogue, emotion, trust_score, action_trigger, audio_url }
     */
    async npcReact(npcData) {
        return this._post('/api/npc/react', npcData);
    }

    /**
     * POST /api/world/tick — World simulation heartbeat.
     * @param {Object} tickData - Full tick payload:
     *   { world_state, recent_events, active_npcs }
     * @returns {Promise<Object>} { actions, narrator, npc_directives, npc_responses, validation_status }
     */
    async worldTick(tickData) {
        return this._post('/api/world/tick', tickData);
    }

    /**
     * POST /api/world/orchestrate — Orchestrator only (no NPC processing).
     * @param {Object} data - { world_state, recent_events }
     * @returns {Promise<Object>} { actions, narrator, npc_directives, validation_status }
     */
    async orchestrate(data) {
        return this._post('/api/world/orchestrate', data);
    }

    /**
     * GET /api/world/health — Backend health check.
     * @returns {Promise<Object>} { status, service }
     */
    async healthCheck() {
        return this._get('/api/world/health');
    }

    /**
     * GET /api/npc/health — NPC service health check.
     * @returns {Promise<Object>} { status, service }
     */
    async npcHealthCheck() {
        return this._get('/api/npc/health');
    }

    // -------- Internal --------

    async _post(path, body) {
        const url = this._baseUrl + path;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this._timeout);

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: controller.signal
            });
            clearTimeout(timer);

            if (!response.ok) {
                const errBody = await response.text();
                throw new Error(`HTTP ${response.status}: ${errBody}`);
            }
            return await response.json();
        } catch (err) {
            clearTimeout(timer);
            if (err.name === 'AbortError') {
                throw new Error(`Request to ${path} timed out after ${this._timeout}ms`);
            }
            throw err;
        }
    }

    async _get(path) {
        const url = this._baseUrl + path;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this._timeout);

        try {
            const response = await fetch(url, {
                method: 'GET',
                signal: controller.signal
            });
            clearTimeout(timer);

            if (!response.ok) {
                const errBody = await response.text();
                throw new Error(`HTTP ${response.status}: ${errBody}`);
            }
            return await response.json();
        } catch (err) {
            clearTimeout(timer);
            if (err.name === 'AbortError') {
                throw new Error(`Request to ${path} timed out after ${this._timeout}ms`);
            }
            throw err;
        }
    }
}
