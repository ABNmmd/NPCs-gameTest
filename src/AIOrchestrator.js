/**
 * AIOrchestrator - Connects the LLM (via Groq) to the game world.
 * 
 * Two AI layers:
 *  1. NPC Conversations - Each NPC gets LLM-powered dialogue with personality & memory
 *  2. World Orchestrator - Periodically analyzes the world and makes autonomous decisions
 *     (spawn events, move NPCs, create narrative moments)
 * 
 * Everything flows through the GameAI bridge using JSON commands.
 */
import { GroqClient } from './GroqClient.js';

export class AIOrchestrator {
    constructor(gameEngine) {
        this.engine = gameEngine;
        this.groq = new GroqClient('');

        // NPC conversation memory: npcId -> [ { role, content } ]
        this.conversationHistory = new Map();
        this.maxHistoryPerNPC = 20;

        // World orchestrator state
        this.worldOrchestratorEnabled = false;
        this.worldOrchestratorInterval = null;
        this.worldOrchestratorCycleSec = 30; // how often the world AI thinks
        this.worldEventLog = []; // recent world events for context
        this.maxWorldEventLog = 30;

        // Status
        this.isProcessing = false;
        this._statusCallback = null;
    }

    // =========================================================================
    //  SETUP
    // =========================================================================

    /** Set or update the Groq API key */
    setApiKey(key) {
        this.groq.setApiKey(key);
        console.log('[AIOrchestrator] API key updated.');
    }

    /** Set the LLM model */
    setModel(model) {
        this.groq.setModel(model);
    }

    isReady() {
        return this.groq.isReady();
    }

    /** Register a callback for status updates (for UI feedback) */
    onStatus(callback) {
        this._statusCallback = callback;
    }

    _setStatus(status) {
        if (this._statusCallback) this._statusCallback(status);
    }

    // =========================================================================
    //  NPC CONVERSATION SYSTEM
    // =========================================================================

    /**
     * Have a conversation turn with an NPC.
     * @param {string} npcId - The NPC to talk to
     * @param {string} playerMessage - What the player says
     * @returns {string} The NPC's response
     */
    async chatWithNPC(npcId, playerMessage) {
        if (!this.groq.isReady()) {
            return "⚠ AI not connected. Enter your Groq API key in the settings panel.";
        }
        if (this.isProcessing) {
            return "⏳ Processing previous request...";
        }

        this.isProcessing = true;
        this._setStatus('thinking');

        try {
            const npcInfo = this.engine.npcManager.serializeNPC(npcId);
            if (!npcInfo) return "That NPC doesn't exist.";

            // Build system prompt for this NPC
            const systemPrompt = this._buildNPCSystemPrompt(npcInfo);

            // Get or create conversation history
            if (!this.conversationHistory.has(npcId)) {
                this.conversationHistory.set(npcId, []);
            }
            const history = this.conversationHistory.get(npcId);

            // Add player message
            history.push({ role: 'user', content: playerMessage });

            // Build messages array: system + context + conversation history
            const messages = [
                { role: 'system', content: systemPrompt },
                ...history
            ];

            // Call Groq
            const result = await this.groq.chat(messages, {
                maxTokens: 256,
                temperature: 0.8
            });

            const npcResponse = result.content.trim();

            // Add assistant response to history
            history.push({ role: 'assistant', content: npcResponse });

            // Trim history if too long
            while (history.length > this.maxHistoryPerNPC) {
                history.shift();
            }

            // Show the response in game
            this.engine.npcManager.npcSay(npcId, npcResponse);

            // Log event
            this._logWorldEvent(`Player talked to ${npcInfo.name}: "${playerMessage}" → "${npcResponse}"`);

            return npcResponse;
        } catch (error) {
            console.error('[AIOrchestrator] NPC chat error:', error);
            return `⚠ AI error: ${error.message}`;
        } finally {
            this.isProcessing = false;
            this._setStatus('idle');
        }
    }

    /**
     * Build the system prompt for an NPC's personality.
     */
    _buildNPCSystemPrompt(npcInfo) {
        const worldConfig = this.engine.configManager.get('world');
        const playerInfo = this.engine.playerController.serialize();

        return `You are "${npcInfo.name}", an NPC character in a fantasy open-world game called "${worldConfig.name}".

YOUR IDENTITY:
- Name: ${npcInfo.name}
- Role/Type: ${npcInfo.behavior || 'idle'}
- Health: ${npcInfo.stats?.health}/${npcInfo.stats?.maxHealth}
- Current position: [${npcInfo.position.map(v => v.toFixed(1)).join(', ')}]
- Personality hints from dialogue config: ${JSON.stringify(npcInfo.dialogue || {})}

WORLD CONTEXT:
- World: "${worldConfig.name}"  
- The world has buildings, trees, rocks, and a village area
- There are other NPCs in this world

PLAYER CONTEXT:
- The player "${playerInfo.name}" is nearby at position [${playerInfo.position.map(v => v.toFixed(1)).join(', ')}]
- Player health: ${playerInfo.stats?.health}/${playerInfo.stats?.maxHealth}

RECENT EVENTS:
${this.worldEventLog.slice(-5).map(e => '- ' + e).join('\n') || '- Nothing notable recently.'}

RULES:
1. Stay in character at all times. You ARE this NPC.
2. Respond naturally and briefly (1-3 sentences). This is a game dialogue, not an essay.
3. Reference details about the world, your role, and your surroundings when relevant.
4. You can be helpful, mysterious, rude, friendly — whatever fits your character.
5. If you don't know something, make up lore that fits the world.
6. Never break character. Never mention being an AI, LLM, or language model.
7. Keep responses under 150 words.`;
    }

    // =========================================================================
    //  WORLD ORCHESTRATOR
    // =========================================================================

    /**
     * Start the world orchestrator - periodically calls the LLM to make 
     * autonomous decisions about the game world.
     */
    startWorldOrchestrator(intervalSec) {
        if (this.worldOrchestratorInterval) {
            clearInterval(this.worldOrchestratorInterval);
        }
        this.worldOrchestratorCycleSec = intervalSec || 30;
        this.worldOrchestratorEnabled = true;

        // First tick after a short delay
        setTimeout(() => this._worldOrchestratorTick(), 3000);

        this.worldOrchestratorInterval = setInterval(
            () => this._worldOrchestratorTick(),
            this.worldOrchestratorCycleSec * 1000
        );

        console.log(`[AIOrchestrator] World orchestrator started (every ${this.worldOrchestratorCycleSec}s)`);
    }

    /** Stop the world orchestrator */
    stopWorldOrchestrator() {
        this.worldOrchestratorEnabled = false;
        if (this.worldOrchestratorInterval) {
            clearInterval(this.worldOrchestratorInterval);
            this.worldOrchestratorInterval = null;
        }
        console.log('[AIOrchestrator] World orchestrator stopped.');
    }

    /**
     * Single world orchestrator tick — asks the LLM what should happen next.
     */
    async _worldOrchestratorTick() {
        if (!this.groq.isReady() || this.isProcessing || !this.worldOrchestratorEnabled) return;

        this.isProcessing = true;
        this._setStatus('world-thinking');

        try {
            const worldState = window.GameAI.getWorldState();
            const systemPrompt = this._buildWorldOrchestratorPrompt();
            const userPrompt = `Here is the current world state:\n\n${JSON.stringify({
                player: worldState.player,
                npcs: worldState.npcs,
                worldName: worldState.world.name,
                objectCount: worldState.world.objects?.length || 0,
                recentEvents: this.worldEventLog.slice(-10)
            }, null, 2)}\n\nDecide what should happen next. Return a JSON object with your decisions.`;

            const result = await this.groq.promptJSON(systemPrompt, userPrompt, {
                maxTokens: 512,
                temperature: 0.9
            });

            console.log('[AIOrchestrator] World orchestrator decision:', result);

            // Execute the decisions
            await this._executeWorldDecisions(result);

        } catch (error) {
            console.error('[AIOrchestrator] World orchestrator error:', error);
        } finally {
            this.isProcessing = false;
            this._setStatus('idle');
        }
    }

    /**
     * Build the system prompt for the world orchestrator.
     */
    _buildWorldOrchestratorPrompt() {
        const npcTemplates = Object.keys(this.engine.configManager.get('npcs').templates);

        return `You are the WORLD ORCHESTRATOR for a fantasy open-world game. You observe the world state and make decisions to create interesting, dynamic events.

AVAILABLE NPC TEMPLATES: ${JSON.stringify(npcTemplates)}

AVAILABLE ACTIONS (you can include any combination):
- "spawnNPC": Spawn a new NPC. Provide { name, template, position: [x,0,z] }
  Position range: x from -80 to 80, z from -80 to 80
- "moveNPC": Move an existing NPC. Provide { id, position: [x,0,z] }  
- "npcSay": Make an NPC say something. Provide { id, message }
- "removeNPC": Remove an NPC. Provide { id }
- "spawnObject": Add a world object. Provide { id, type: "tree"|"rock"|"building", position: [x,0,z] }
- "narrative": A text description of what's happening (shown to player)

RULES:
1. Don't overwhelm the world — make 0-3 actions per tick.
2. Sometimes do nothing (return empty actions) — the world doesn't always need to change.
3. Create interesting scenarios: travelers arriving, guards changing posts, merchants setting up shop.
4. React to player position — spawn things nearby (within 20-40 units) sometimes.
5. Don't remove NPCs that the player might be interacting with.
6. Keep NPC names unique and thematic.
7. Position coordinates should be reasonable (within -80 to 80 range).

Respond with ONLY a valid JSON object in this format:
{
  "thought": "Brief reasoning about what should happen",
  "actions": [
    { "type": "spawnNPC", "params": { "name": "...", "template": "...", "position": [x, 0, z] } },
    { "type": "npcSay", "params": { "id": "...", "message": "..." } },
    { "type": "narrative", "params": { "message": "..." } }
  ]
}

If nothing should happen, return: { "thought": "...", "actions": [] }`;
    }

    /**
     * Execute the world orchestrator's decisions via the GameAI bridge.
     */
    async _executeWorldDecisions(decision) {
        if (!decision || !decision.actions || !Array.isArray(decision.actions)) return;

        for (const action of decision.actions) {
            try {
                switch (action.type) {
                    case 'spawnNPC': {
                        const result = window.GameAI.spawnNPC(action.params);
                        if (result.success) {
                            this._logWorldEvent(`[World] New arrival: ${action.params.name} (${action.params.template})`);
                        }
                        break;
                    }
                    case 'moveNPC': {
                        window.GameAI.moveNPC(action.params.id, action.params.position, action.params.speed);
                        this._logWorldEvent(`[World] ${action.params.id} is moving to a new location`);
                        break;
                    }
                    case 'npcSay': {
                        window.GameAI.npcSay(action.params.id, action.params.message);
                        this._logWorldEvent(`[World] ${action.params.id} said: "${action.params.message}"`);
                        break;
                    }
                    case 'removeNPC': {
                        window.GameAI.removeNPC(action.params.id);
                        this._logWorldEvent(`[World] ${action.params.id} has left the area`);
                        break;
                    }
                    case 'spawnObject': {
                        window.GameAI.spawnObject(action.params);
                        this._logWorldEvent(`[World] New ${action.params.type} appeared`);
                        break;
                    }
                    case 'narrative': {
                        this._logWorldEvent(`[Narrative] ${action.params.message}`);
                        // Show narrative to player via the dialog UI
                        this.engine._showDialog('World', action.params.message);
                        break;
                    }
                    default:
                        console.warn('[AIOrchestrator] Unknown action type:', action.type);
                }
            } catch (e) {
                console.error('[AIOrchestrator] Failed to execute action:', action, e);
            }
        }

        if (decision.thought) {
            console.log('[AIOrchestrator] World thought:', decision.thought);
        }
    }

    // =========================================================================
    //  EVENT LOG
    // =========================================================================

    _logWorldEvent(event) {
        const entry = `[${new Date().toLocaleTimeString()}] ${event}`;
        this.worldEventLog.push(entry);
        while (this.worldEventLog.length > this.maxWorldEventLog) {
            this.worldEventLog.shift();
        }

        // Notify UI
        if (this._statusCallback) {
            this._statusCallback('event', entry);
        }
    }

    // =========================================================================
    //  MANUAL AI COMMANDS (for direct player use)
    // =========================================================================

    /**
     * Ask the AI to do something in natural language.
     * The LLM translates the request into game commands.
     * e.g. "spawn 3 guards near me" or "make all NPCs come to the village"
     */
    async executeNaturalLanguage(instruction) {
        if (!this.groq.isReady()) {
            return { success: false, error: 'API key not set' };
        }
        if (this.isProcessing) {
            return { success: false, error: 'Processing previous request' };
        }

        this.isProcessing = true;
        this._setStatus('thinking');

        try {
            const worldState = window.GameAI.getWorldState();
            const npcTemplates = Object.keys(this.engine.configManager.get('npcs').templates);

            const systemPrompt = `You are an AI game master for a fantasy open-world game. The player is giving you a natural language instruction. Translate it into game commands.

AVAILABLE NPC TEMPLATES: ${JSON.stringify(npcTemplates)}
AVAILABLE OBJECT TYPES: ["tree", "rock", "building", "box", "sphere", "cylinder", "cone"]

CURRENT WORLD STATE (summary):
- Player position: [${worldState.player.position.map(v => v.toFixed(1)).join(', ')}]
- Active NPCs: ${worldState.npcs.map(n => `${n.name}(${n.id})`).join(', ') || 'none'}
- Position range: -80 to 80 for x and z

Return ONLY a valid JSON object:
{
  "interpretation": "What you understood the player wants",
  "commands": [
    { "command": "spawnNPC", "params": { "name": "...", "template": "...", "position": [x,0,z] } },
    { "command": "moveNPC", "params": { "id": "...", "position": [x,0,z], "speed": 3 } },
    { "command": "removeNPC", "params": { "id": "..." } },
    { "command": "npcSay", "params": { "id": "...", "message": "..." } },
    { "command": "teleportPlayer", "params": { "position": [x,0,z] } },
    { "command": "spawnObject", "params": { "id": "...", "type": "...", "position": [x,0,z] } }
  ],
  "narration": "Optional flavor text to show the player"
}`;

            const result = await this.groq.promptJSON(systemPrompt, instruction, {
                maxTokens: 512,
                temperature: 0.7
            });

            console.log('[AIOrchestrator] Natural language result:', result);

            // Execute each command through the bridge
            const results = [];
            if (result.commands && Array.isArray(result.commands)) {
                for (const cmd of result.commands) {
                    const r = window.GameAI.executeCommand(cmd);
                    results.push(r);
                }
            }

            // Show narration if any
            if (result.narration) {
                this.engine._showDialog('Game Master', result.narration);
                this._logWorldEvent(`[GM] ${result.narration}`);
            }

            return {
                success: true,
                interpretation: result.interpretation,
                narration: result.narration,
                commandResults: results
            };

        } catch (error) {
            console.error('[AIOrchestrator] Natural language error:', error);
            return { success: false, error: error.message };
        } finally {
            this.isProcessing = false;
            this._setStatus('idle');
        }
    }
}
