/**
 * WorldAI - Manages AI world state, tick loop, NPC conversations, and
 * translates backend responses into game commands.
 *
 * This module bridges the Babylon.js game with the FastAPI backend that runs:
 *   - World Orchestrator (Groq LLM)  → world events, NPC directives
 *   - NPC Agent (Ollama LLM)         → per-NPC dialogue, emotion, actions
 *
 * Two main flows:
 *   1. Player chats with NPC  → POST /api/npc/react
 *   2. World tick timer       → POST /api/world/tick
 */
import { AIClient } from './AIClient.js';

export class WorldAI {
    constructor(gameEngine) {
        this.engine = gameEngine;
        this.client = new AIClient();

        // ─── Connection state ───
        this._connected = false;
        this._statusCallbacks = [];

        // ─── World state tracked client-side ───
        this.worldState = {
            player_karma: 50,
            weather: 'clear',
            time_of_day: 'morning',
            tension_level: 0,
            active_npcs: [],          // lightweight list for orchestrator
            active_events: [],
            recent_player_actions: [] // last N player actions
        };

        // ─── Recent events (for next tick) ───
        this._recentEvents = [];

        // ─── Tick loop ───
        this._tickInterval = null;
        this._tickRunning = false;
        this._tickBusy = false;

        // ─── NPC AI state per NPC ───
        // Maps npc_id → { npc_identity, voice_id, memory, trust_score, emotion, conversation_history, location, type }
        this._npcAIState = new Map();

        // ─── Audio ───
        this._currentAudio = null;
    }

    // ================================================================
    //  Configuration
    // ================================================================

    setBaseUrl(url) {
        this.client.setBaseUrl(url);
    }

    getBaseUrl() {
        return this.client.getBaseUrl();
    }

    /** Check if the backend is reachable */
    async checkConnection() {
        try {
            await this.client.healthCheck();
            this._connected = true;
            this._emitStatus('connected', 'Backend connected');
            return true;
        } catch (e) {
            this._connected = false;
            this._emitStatus('disconnected', 'Backend unreachable');
            return false;
        }
    }

    isConnected() {
        return this._connected;
    }

    // ================================================================
    //  NPC AI State Management
    // ================================================================

    /**
     * Register or update AI state for an NPC. Called when an NPC is spawned
     * or when the config includes AI fields.
     */
    registerNPC(npcId, aiFields) {
        const existing = this._npcAIState.get(npcId) || {};
        this._npcAIState.set(npcId, {
            npc_identity: aiFields.npc_identity || existing.npc_identity || 'A generic NPC',
            voice_id: aiFields.voice_id || existing.voice_id || 'JBFqnCBsd6RMkjVDRZzb',
            memory: aiFields.memory || existing.memory || {
                short_term: [],
                long_term_summary: '',
                relationship_history: []
            },
            trust_score: aiFields.trust_score ?? existing.trust_score ?? 5,
            emotion: aiFields.emotion || existing.emotion || 'NEUTRAL',
            conversation_history: aiFields.conversation_history || existing.conversation_history || [],
            location: aiFields.location || existing.location || 'unknown',
            type: aiFields.type || existing.type || 'villager'
        });
    }

    /** Remove AI state when NPC is removed */
    unregisterNPC(npcId) {
        this._npcAIState.delete(npcId);
    }

    /** Get AI state for a single NPC */
    getNPCAIState(npcId) {
        return this._npcAIState.get(npcId) || null;
    }

    /** Update a specific field in NPC AI state */
    updateNPCAIState(npcId, patch) {
        const state = this._npcAIState.get(npcId);
        if (!state) return;
        Object.assign(state, patch);
    }

    // ================================================================
    //  Player Actions & Karma
    // ================================================================

    /**
     * Record a player action. Adjusts karma and queues as a recent event.
     * @param {string} action - e.g. "helped_lost_child", "attacked_merchant"
     * @param {number} [karmaChange=0] - positive = good, negative = bad
     */
    addPlayerAction(action, karmaChange = 0) {
        this.worldState.recent_player_actions.push(action);
        // Keep last 20
        if (this.worldState.recent_player_actions.length > 20) {
            this.worldState.recent_player_actions.shift();
        }

        this.worldState.player_karma = Math.max(0, Math.min(100,
            this.worldState.player_karma + karmaChange));

        this._recentEvents.push({
            source: 'player',
            action: action,
            time: 0
        });

        this._emitStatus('event', `Player: ${action} (karma ${karmaChange >= 0 ? '+' : ''}${karmaChange})`);
    }

    /** Add a generic world event */
    addEvent(source, action) {
        this._recentEvents.push({ source, action, time: 0 });
    }

    // ================================================================
    //  NPC Conversation (Player → NPC)
    // ================================================================

    /**
     * Send a player message to an NPC via /api/npc/react.
     * @param {string} npcId
     * @param {string} playerMessage
     * @returns {Promise<Object>} { dialogue, emotion, trust_score, action_trigger, audio_url, error? }
     */
    async chatWithNPC(npcId, playerMessage) {
        if (!this._connected) {
            return { dialogue: 'AI backend not connected.', error: 'not_connected' };
        }

        const aiState = this._npcAIState.get(npcId);
        if (!aiState) {
            return { dialogue: 'NPC not registered with AI.', error: 'no_ai_state' };
        }

        this._emitStatus('thinking', `${npcId} is thinking...`);

        // Add the player message to conversation history
        aiState.conversation_history.push({
            role: 'user',
            content: playerMessage
        });

        // Get NPC location from game
        const npcInfo = this.engine.npcManager.serializeNPC(npcId);
        const npcLocation = npcInfo ? this._positionToLocation(npcInfo.position) : aiState.location;

        try {
            const response = await this.client.npcReact({
                npc_id: npcId,
                npc_identity: aiState.npc_identity,
                voice_id: aiState.voice_id,
                memory: aiState.memory,
                trust_score: aiState.trust_score,
                emotion: aiState.emotion,
                world_state: {
                    location: npcLocation,
                    weather: this.worldState.weather,
                    time_of_day: this.worldState.time_of_day,
                    tension_level: this.worldState.tension_level
                },
                recent_events: [
                    { source: 'player', action: playerMessage, time: 0 }
                ],
                conversation_history: aiState.conversation_history
            });

            // Update NPC AI state from response
            aiState.emotion = response.emotion || aiState.emotion;
            aiState.trust_score = response.trust_score ?? aiState.trust_score;

            // Add NPC reply to conversation history
            aiState.conversation_history.push({
                role: 'assistant',
                content: response.dialogue || ''
            });

            // Add to short-term memory
            aiState.memory.short_term.push(`Player said: "${playerMessage}"`);
            if (aiState.memory.short_term.length > 10) {
                aiState.memory.short_term.shift();
            }

            // Play audio if available
            if (response.audio_url) {
                this._playAudio(response.audio_url);
            }

            this._emitStatus('idle', 'Connected');

            return response;

        } catch (err) {
            console.error('[WorldAI] NPC react error:', err);
            this._emitStatus('error', err.message);
            return { dialogue: 'The NPC seems distracted...', error: err.message };
        }
    }

    // ================================================================
    //  World Tick Loop
    // ================================================================

    /**
     * Start the world tick loop.
     * @param {number} intervalSec - Seconds between ticks (default 20)
     */
    startTick(intervalSec = 20) {
        if (this._tickRunning) this.stopTick();
        this._tickRunning = true;
        this._emitStatus('event', `World tick started (every ${intervalSec}s)`);

        // Run first tick quickly
        setTimeout(() => this._doTick(), 2000);

        this._tickInterval = setInterval(() => this._doTick(), intervalSec * 1000);
    }

    /** Stop the world tick loop */
    stopTick() {
        if (this._tickInterval) {
            clearInterval(this._tickInterval);
            this._tickInterval = null;
        }
        this._tickRunning = false;
        this._emitStatus('event', 'World tick stopped');
    }

    isTickRunning() {
        return this._tickRunning;
    }

    /** Execute a single world tick */
    async _doTick() {
        if (this._tickBusy || !this._connected) return;
        this._tickBusy = true;
        this._emitStatus('world-thinking', 'World AI thinking...');

        try {
            // Build active_npcs snapshot for the tick
            const activeNpcsForState = [];
            const activeNpcsMap = {};

            for (const [npcId, aiState] of this._npcAIState) {
                const npcInfo = this.engine.npcManager.serializeNPC(npcId);
                if (!npcInfo) continue;

                const location = this._positionToLocation(npcInfo.position);

                activeNpcsForState.push({
                    id: npcId,
                    type: aiState.type,
                    location: location,
                    mood: aiState.emotion.toLowerCase()
                });

                activeNpcsMap[npcId] = {
                    npc_identity: aiState.npc_identity,
                    voice_id: aiState.voice_id,
                    location: location,
                    type: aiState.type,
                    memory: aiState.memory,
                    trust_score: aiState.trust_score,
                    emotion: aiState.emotion,
                    conversation_history: aiState.conversation_history
                };
            }

            // Build tick request
            const tickData = {
                world_state: {
                    ...this.worldState,
                    active_npcs: activeNpcsForState
                },
                recent_events: this._recentEvents.splice(0), // drain events
                active_npcs: activeNpcsMap
            };

            const response = await this.client.worldTick(tickData);

            // Process the tick response
            this._processTickResponse(response);

            this._emitStatus('idle', 'Connected');

        } catch (err) {
            console.error('[WorldAI] Tick error:', err);
            this._emitStatus('error', `Tick error: ${err.message}`);
        } finally {
            this._tickBusy = false;
        }
    }

    // ================================================================
    //  Tick Response Processing
    // ================================================================

    _processTickResponse(response) {
        // 1. Process world actions
        if (response.actions && response.actions.length > 0) {
            for (const action of response.actions) {
                this._processWorldAction(action);
            }
        }

        // 2. Display narrator text
        if (response.narrator) {
            this._emitStatus('narrator', response.narrator);
        }

        // 3. Process NPC responses (each NPC's independent reaction)
        if (response.npc_responses && response.npc_responses.length > 0) {
            for (const npcResp of response.npc_responses) {
                this._processNPCResponse(npcResp);
            }
        }
    }

    /**
     * Process a world action from the orchestrator.
     * Actions may include: spawn_npc, remove_npc, change_weather, spawn_vehicle,
     * trigger_event, update_tension, send_to_npc, etc.
     */
    _processWorldAction(action) {
        const type = action.type || action.action;
        this._emitStatus('event', `World action: ${type}`);

        switch (type) {
            case 'spawn_npc': {
                const template = action.npc_type || action.template || 'villager';
                const name = action.name || `${template}_${Date.now()}`;
                const position = action.position || this._randomNearPlayer(15);
                const npcId = action.npc_id || `npc_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

                // Spawn in game
                const result = this.engine.aiBridge.executeCommand({
                    command: 'spawnNPC',
                    params: {
                        id: npcId,
                        name: name,
                        template: template,
                        position: position
                    }
                });

                // Register AI state
                if (result.success) {
                    this.registerNPC(npcId, {
                        npc_identity: action.npc_identity || `A ${template} NPC`,
                        voice_id: action.voice_id || 'JBFqnCBsd6RMkjVDRZzb',
                        type: template,
                        location: this._positionToLocation(position)
                    });
                }
                break;
            }

            case 'remove_npc': {
                const npcId = action.npc_id || action.id;
                if (npcId) {
                    this.engine.aiBridge.executeCommand({
                        command: 'removeNPC',
                        params: { id: npcId }
                    });
                    this.unregisterNPC(npcId);
                }
                break;
            }

            case 'move_npc': {
                const npcId = action.npc_id || action.id;
                const position = action.position || action.target;
                if (npcId && position) {
                    this.engine.aiBridge.executeCommand({
                        command: 'moveNPC',
                        params: { id: npcId, position: position, speed: action.speed }
                    });
                }
                break;
            }

            case 'change_weather': {
                this.worldState.weather = action.weather || action.value || 'clear';
                this._emitStatus('event', `Weather changed to: ${this.worldState.weather}`);
                // Optionally adjust fog/sky
                if (action.weather === 'rainy' || action.weather === 'stormy') {
                    this.engine.aiBridge.executeCommand({
                        command: 'updateWorld',
                        params: { fog: { density: 0.008 } }
                    });
                } else if (action.weather === 'clear') {
                    this.engine.aiBridge.executeCommand({
                        command: 'updateWorld',
                        params: { fog: { density: 0.0035 } }
                    });
                }
                break;
            }

            case 'update_tension': {
                this.worldState.tension_level = action.value ?? action.tension_level ?? this.worldState.tension_level;
                this._emitStatus('event', `Tension: ${this.worldState.tension_level}`);
                break;
            }

            case 'trigger_event': {
                const eventName = action.event || action.name || 'unknown_event';
                this.worldState.active_events.push(eventName);
                // Keep last 10
                if (this.worldState.active_events.length > 10) {
                    this.worldState.active_events.shift();
                }
                this._emitStatus('event', `Event triggered: ${eventName}`);
                break;
            }

            case 'update_time': {
                this.worldState.time_of_day = action.value || action.time_of_day || this.worldState.time_of_day;
                this._emitStatus('event', `Time: ${this.worldState.time_of_day}`);
                break;
            }

            case 'spawn_object':
            case 'spawn_vehicle': {
                const objType = action.object_type || action.type || 'box';
                this.engine.aiBridge.executeCommand({
                    command: 'spawnObject',
                    params: {
                        id: action.id || `obj_${Date.now()}`,
                        type: objType,
                        position: action.position || this._randomNearPlayer(20)
                    }
                });
                break;
            }

            default:
                console.log('[WorldAI] Unknown action type:', type, action);
        }
    }

    /**
     * Process an individual NPC's reaction from the tick response.
     */
    _processNPCResponse(npcResp) {
        if (npcResp.error) {
            console.warn(`[WorldAI] NPC ${npcResp.npc_id} error:`, npcResp.error);
            return;
        }

        const npcId = npcResp.npc_id;
        const aiState = this._npcAIState.get(npcId);

        // Update AI state
        if (aiState) {
            if (npcResp.emotion) aiState.emotion = npcResp.emotion;
            if (npcResp.trust_score != null) aiState.trust_score = npcResp.trust_score;
        }

        // Display NPC dialogue
        if (npcResp.dialogue) {
            this.engine.aiBridge.executeCommand({
                command: 'npcSay',
                params: { id: npcId, message: npcResp.dialogue }
            });
        }

        // Play NPC audio
        if (npcResp.audio_url) {
            this._playAudio(npcResp.audio_url);
        }

        // Handle action trigger
        if (npcResp.action_trigger && npcResp.action_trigger !== 'NONE') {
            this._processActionTrigger(npcId, npcResp.action_trigger);
        }

        this._emitStatus('event', `NPC ${npcId}: ${npcResp.emotion || ''} → ${npcResp.action_trigger || 'NONE'}`);
    }

    /**
     * Translate NPC action triggers into game behaviors.
     */
    _processActionTrigger(npcId, trigger) {
        switch (trigger) {
            case 'ATTACK': {
                // Move toward player aggressively
                const playerPos = this.engine.playerController.getPosition();
                this.engine.aiBridge.executeCommand({
                    command: 'moveNPC',
                    params: { id: npcId, position: playerPos, speed: 4 }
                });
                this.worldState.tension_level = Math.min(10, this.worldState.tension_level + 2);
                break;
            }
            case 'FLEE':
            case 'WALK_AWAY': {
                // Move away from player
                const pPos = this.engine.playerController.getPosition();
                const npcInfo = this.engine.npcManager.serializeNPC(npcId);
                if (npcInfo) {
                    const awayX = npcInfo.position[0] + (npcInfo.position[0] - pPos[0]) * 2;
                    const awayZ = npcInfo.position[2] + (npcInfo.position[2] - pPos[2]) * 2;
                    this.engine.aiBridge.executeCommand({
                        command: 'moveNPC',
                        params: { id: npcId, position: [awayX, 0, awayZ], speed: trigger === 'FLEE' ? 5 : 2 }
                    });
                }
                break;
            }
            case 'FOLLOW_PLAYER': {
                this.engine.aiBridge.executeCommand({
                    command: 'setNPCFollow',
                    params: { id: npcId, targetId: 'player', distance: 3 }
                });
                break;
            }
            case 'GIVE_ITEM': {
                this._emitStatus('event', `${npcId} wants to give you an item!`);
                break;
            }
            case 'TRADE': {
                this._emitStatus('event', `${npcId} wants to trade.`);
                break;
            }
            case 'CALL_GUARDS': {
                this._emitStatus('event', `${npcId} is calling the guards!`);
                this.worldState.tension_level = Math.min(10, this.worldState.tension_level + 3);
                break;
            }
            default:
                console.log(`[WorldAI] Unhandled action trigger: ${trigger}`);
        }
    }

    // ================================================================
    //  Audio Playback
    // ================================================================

    _playAudio(url) {
        try {
            if (this._currentAudio) {
                this._currentAudio.pause();
                this._currentAudio = null;
            }
            this._currentAudio = new Audio(url);
            this._currentAudio.volume = 0.8;
            this._currentAudio.play().catch(e => {
                console.warn('[WorldAI] Audio playback failed:', e.message);
            });
        } catch (e) {
            console.warn('[WorldAI] Audio error:', e);
        }
    }

    // ================================================================
    //  Helpers
    // ================================================================

    /** Convert a [x, y, z] position to a location name for the NPC agent */
    _positionToLocation(pos) {
        if (!pos) return 'unknown';
        const x = pos[0], z = pos[2];

        // Check proximity to known landmarks
        const worldCfg = this.engine.configManager.get('world');
        const spawnPoints = worldCfg.spawnPoints || {};

        for (const [name, sp] of Object.entries(spawnPoints)) {
            const dx = x - sp[0], dz = z - sp[2];
            if (Math.sqrt(dx * dx + dz * dz) < 15) {
                return name.replace(/_/g, ' ');
            }
        }

        // Quadrant-based fallback
        if (Math.abs(x) < 15 && Math.abs(z) < 15) return 'center plains';
        if (x > 20 && z > 15) return 'village area';
        if (x < -20) return 'western woods';
        if (z < -20) return 'southern fields';
        if (x > 40) return 'eastern outskirts';
        return 'open plains';
    }

    /** Generate a random position near the player */
    _randomNearPlayer(range) {
        const pPos = this.engine.playerController.getPosition();
        const angle = Math.random() * Math.PI * 2;
        const dist = 5 + Math.random() * range;
        return [
            parseFloat((pPos[0] + Math.cos(angle) * dist).toFixed(1)),
            0,
            parseFloat((pPos[2] + Math.sin(angle) * dist).toFixed(1))
        ];
    }

    // ================================================================
    //  Status & Events
    // ================================================================

    /** Register a status callback: (status, data) => void */
    onStatus(callback) {
        this._statusCallbacks.push(callback);
        return () => {
            this._statusCallbacks = this._statusCallbacks.filter(cb => cb !== callback);
        };
    }

    _emitStatus(status, data) {
        for (const cb of this._statusCallbacks) {
            try { cb(status, data); } catch (e) { /* ignore */ }
        }
    }

    /** Clean up */
    dispose() {
        this.stopTick();
        if (this._currentAudio) {
            this._currentAudio.pause();
            this._currentAudio = null;
        }
    }
}
