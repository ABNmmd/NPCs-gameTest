/**
 * GameEngine - Main orchestrator. Initializes Babylon.js, coordinates all managers,
 * and runs the game loop. Everything is config-driven.
 */
import { ConfigManager } from './ConfigManager.js';
import { WorldManager } from './WorldManager.js';
import { PlayerController } from './PlayerController.js';
import { NPCManager } from './NPCManager.js';
import { AIBridge } from './AIBridge.js';
import { WorldAI } from './WorldAI.js';

export class GameEngine {
    constructor() {
        this.canvas = null;
        this.babylonEngine = null;
        this.scene = null;

        this.configManager = new ConfigManager();
        this.worldManager = null;
        this.playerController = null;
        this.npcManager = null;
        this.aiBridge = null;
        this.worldAI = null;

        this._hud = null;
        this._dialogUI = null;
        this._consoleOpen = false;
        this._chatOpen = false;
        this._activeNPCChat = null;
        this._interactionCooldown = 0;
    }

    /** Full initialization pipeline */
    async initialize(canvasId = 'gameCanvas') {
        // 1. Load configs
        await this.configManager.loadAll();

        // 2. Initialize Babylon
        this.canvas = document.getElementById(canvasId);
        this.babylonEngine = new BABYLON.Engine(this.canvas, true, {
            preserveDrawingBuffer: true,
            stencil: true
        });
        this.scene = new BABYLON.Scene(this.babylonEngine);

        // 3. Build world
        this.worldManager = new WorldManager(this.scene, this.configManager);
        this.worldManager.build();

        // 4. Initialize player
        this.playerController = new PlayerController(this.scene, this.configManager, this.worldManager);
        this.playerController.initialize();

        // 5. Initialize NPCs
        this.npcManager = new NPCManager(this.scene, this.configManager, this.worldManager);
        this.npcManager.initialize();

        // 6. Initialize AI Bridge (exposes window.GameAI)
        this.aiBridge = new AIBridge(this);
        this.aiBridge.initialize();

        // 7. Initialize WorldAI (backend integration)
        this.worldAI = new WorldAI(this);
        this._registerExistingNPCs();

        // 8. Setup HUD and UI
        this._setupHUD();
        this._setupConsole();
        this._setupNPCInteraction();
        this._setupAIPanel();
        this._setupChatPanel();
        this._setupNarratorOverlay();

        // 9. Setup render loop
        this._setupRenderLoop();

        // 10. Handle window resize
        window.addEventListener('resize', () => this.babylonEngine.resize());

        // 11. Load saved backend URL and auto-connect
        this._loadSavedSettings();

        // 12. Listen for NPC spawn/remove to sync with WorldAI
        this.npcManager.onEvent((event, data) => {
            if (event === 'npcSpawned') {
                const npcInfo = this.npcManager.serializeNPC(data.id);
                if (npcInfo?.ai) {
                    this.worldAI.registerNPC(data.id, npcInfo.ai);
                }
            } else if (event === 'npcRemoved') {
                this.worldAI.unregisterNPC(data.id);
            }
        });

        console.log('[GameEngine] Initialization complete. Game is ready.');
        console.log('[GameEngine] Press E near an NPC to interact / chat.');
        console.log('[GameEngine] Press ` (backtick) to open command console.');
        console.log('[GameEngine] Click ⚙ AI to configure backend connection.');
    }

    /** Register all existing NPCs with WorldAI on startup */
    _registerExistingNPCs() {
        for (const npc of this.npcManager.npcs.values()) {
            const ai = npc.config.ai;
            if (ai) {
                this.worldAI.registerNPC(npc.id, {
                    npc_identity: ai.npc_identity || `A ${ai.type || 'generic'} NPC`,
                    voice_id: ai.voice_id,
                    type: ai.type,
                    trust_score: ai.trust_score,
                    emotion: ai.emotion,
                    location: this.worldAI._positionToLocation(npc.config.position)
                });
            }
        }
    }

    /** Load saved settings from localStorage */
    _loadSavedSettings() {
        const savedUrl = localStorage.getItem('ai_backend_url');
        if (savedUrl) {
            this.worldAI.setBaseUrl(savedUrl);
            const urlInput = document.getElementById('aiBackendUrl');
            if (urlInput) urlInput.value = savedUrl;
            // Auto-connect on load
            this.worldAI.checkConnection();
        }
    }

    /** Start the render loop */
    start() {
        this.babylonEngine.runRenderLoop(() => {
            this.scene.render();
        });
    }

    // -------- Render Loop --------

    _setupRenderLoop() {
        let lastTime = performance.now();

        this.scene.onBeforeRenderObservable.add(() => {
            const now = performance.now();
            const dt = Math.min((now - lastTime) / 1000, 0.1); // cap at 100ms
            lastTime = now;

            // Update player
            this.playerController.update(dt);

            // Update NPCs
            const playerPos = this.playerController.getPosition();
            this.npcManager.update(dt, playerPos);

            // Update HUD
            this._updateHUD(dt);

            // Update interaction cooldown
            if (this._interactionCooldown > 0) this._interactionCooldown -= dt;
        });
    }

    // -------- HUD --------

    _setupHUD() {
        const hud = document.getElementById('hud');
        if (hud) {
            this._hud = hud;
        }
    }

    _updateHUD(dt) {
        if (!this._hud) return;
        const pos = this.playerController.getPosition();
        const stats = this.playerController.stats;
        const npcCount = this.npcManager.npcs.size;
        const fps = this.babylonEngine.getFps().toFixed(0);
        const karma = this.worldAI.worldState.player_karma;
        const weather = this.worldAI.worldState.weather;

        this._hud.innerHTML = `
            <div><strong>FPS:</strong> ${fps}</div>
            <div><strong>Pos:</strong> ${pos[0].toFixed(1)}, ${pos[1].toFixed(1)}, ${pos[2].toFixed(1)}</div>
            <div><strong>HP:</strong> ${stats.health}/${stats.maxHealth}</div>
            <div><strong>NPCs:</strong> ${npcCount}</div>
            <div><strong>Karma:</strong> ${karma}</div>
            <div><strong>Weather:</strong> ${weather}</div>
        `;
    }

    // -------- NPC Interaction --------

    _setupNPCInteraction() {
        this._dialogUI = document.getElementById('dialogUI');

        // Listen for NPC speak events
        this.npcManager.onEvent((event, data) => {
            if (event === 'npcSpeak') {
                this._showDialog(data.name, data.message);
            }
        });

        // E key interaction
        window.addEventListener('keydown', (e) => {
            if (e.key.toLowerCase() === 'e' && !this._consoleOpen && !this._chatOpen) {
                this._tryInteract();
            }
        });
    }

    _tryInteract() {
        if (this._interactionCooldown > 0) return;
        this._interactionCooldown = 0.5;

        const playerPos = this.playerController.getPosition();
        const interactRange = this.configManager.get('player').interactRange || 4;
        const npc = this.npcManager.getNearestNPC(playerPos, interactRange);

        if (npc && npc.config.interactable) {
            // If backend is connected and NPC has AI, open chat panel
            if (this.worldAI.isConnected() && this.worldAI.getNPCAIState(npc.id)) {
                this._openChatWith(npc);
            } else {
                // Fallback to static greeting
                const greeting = npc.config.dialogue?.greeting || 'Hello.';
                this._showDialog(npc.name, greeting);
            }

            this.aiBridge.emitPlayerEvent('playerInteracted', {
                npcId: npc.id,
                npcName: npc.name,
                playerPosition: playerPos
            });

            this.worldAI.addPlayerAction(`interacted_with_${npc.name.toLowerCase().replace(/\s+/g, '_')}`, 1);
        }
    }

    _showDialog(name, message) {
        if (!this._dialogUI) return;
        this._dialogUI.innerHTML = `<strong>${name}:</strong> ${message}`;
        this._dialogUI.style.display = 'block';
        this._dialogUI.style.opacity = '1';

        // Auto-hide after 4 seconds
        clearTimeout(this._dialogTimer);
        this._dialogTimer = setTimeout(() => {
            this._dialogUI.style.opacity = '0';
            setTimeout(() => { this._dialogUI.style.display = 'none'; }, 300);
        }, 4000);
    }

    // -------- Command Console --------

    _setupConsole() {
        const consolePanel = document.getElementById('consolePanel');
        const consoleInput = document.getElementById('consoleInput');
        const consoleOutput = document.getElementById('consoleOutput');
        const consoleSend = document.getElementById('consoleSend');

        if (!consolePanel || !consoleInput) return;

        // Toggle with backtick
        window.addEventListener('keydown', (e) => {
            if (e.key === '`' || e.key === '~') {
                e.preventDefault();
                this._consoleOpen = !this._consoleOpen;
                consolePanel.style.display = this._consoleOpen ? 'flex' : 'none';
                if (this._consoleOpen) {
                    consoleInput.focus();
                    this.playerController.camera.detachControl();
                } else {
                    const canvas = this.scene.getEngine().getRenderingCanvas();
                    this.playerController.camera.attachControl(canvas, true);
                }
            }
        });

        const execute = () => {
            const text = consoleInput.value.trim();
            if (!text) return;

            try {
                const cmd = JSON.parse(text);
                const result = this.aiBridge.executeCommand(cmd);
                this._appendConsoleOutput(`> ${text}`, 'input');
                this._appendConsoleOutput(JSON.stringify(result, null, 2), result.success ? 'success' : 'error');
            } catch (e) {
                this._appendConsoleOutput(`> ${text}`, 'input');
                this._appendConsoleOutput(`Parse error: ${e.message}`, 'error');
            }
            consoleInput.value = '';
        };

        consoleInput.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') execute();
        });
        if (consoleSend) consoleSend.addEventListener('click', execute);
    }

    _appendConsoleOutput(text, type) {
        const output = document.getElementById('consoleOutput');
        if (!output) return;
        const line = document.createElement('div');
        line.className = `console-line console-${type}`;
        line.textContent = text;
        output.appendChild(line);
        output.scrollTop = output.scrollHeight;
    }

    // -------- AI Settings Panel --------

    _setupAIPanel() {
        const panel = document.getElementById('aiSettingsPanel');
        const toggleBtn = document.getElementById('aiSettingsToggle');
        const urlInput = document.getElementById('aiBackendUrl');
        const connectBtn = document.getElementById('aiConnect');
        const worldToggle = document.getElementById('aiWorldToggle');
        const worldInterval = document.getElementById('aiWorldInterval');
        const statusDot = document.getElementById('aiStatusDot');
        const statusText = document.getElementById('aiStatusText');

        if (!panel || !toggleBtn) return;

        // Toggle panel
        toggleBtn.addEventListener('click', () => {
            const visible = panel.style.display === 'block';
            panel.style.display = visible ? 'none' : 'block';
        });

        // Connect button
        if (connectBtn) {
            connectBtn.addEventListener('click', async () => {
                const url = urlInput?.value.trim();
                if (url) {
                    this.worldAI.setBaseUrl(url);
                    localStorage.setItem('ai_backend_url', url);
                    this._updateAIStatus('connecting', 'Connecting...');
                    const ok = await this.worldAI.checkConnection();
                    if (!ok) {
                        this._updateAIStatus('disconnected', 'Connection failed');
                    }
                }
            });
        }

        // World orchestrator toggle
        if (worldToggle) {
            worldToggle.addEventListener('change', () => {
                if (worldToggle.checked) {
                    if (!this.worldAI.isConnected()) {
                        worldToggle.checked = false;
                        this._appendEventLog('Connect to backend first!');
                        return;
                    }
                    const interval = parseInt(worldInterval?.value) || 20;
                    this.worldAI.startTick(interval);
                } else {
                    this.worldAI.stopTick();
                }
            });
        }

        // Status callback from WorldAI
        this.worldAI.onStatus((status, data) => {
            switch (status) {
                case 'connected':
                    this._updateAIStatus('connected', 'Connected');
                    break;
                case 'disconnected':
                    this._updateAIStatus('disconnected', data || 'Disconnected');
                    break;
                case 'thinking':
                case 'world-thinking':
                    this._updateAIStatus('thinking', data || 'AI thinking...');
                    break;
                case 'idle':
                    this._updateAIStatus('connected', 'Connected');
                    break;
                case 'error':
                    this._updateAIStatus('error', data || 'Error');
                    break;
                case 'event':
                    this._appendEventLog(data);
                    break;
                case 'narrator':
                    this._showNarrator(data);
                    this._appendEventLog(`Narrator: ${data}`);
                    break;
            }
        });
    }

    _updateAIStatus(state, text) {
        const dot = document.getElementById('aiStatusDot');
        const label = document.getElementById('aiStatusText');
        if (dot) dot.className = 'status-dot status-' + state;
        if (label) label.textContent = text;
    }

    _appendEventLog(text) {
        const log = document.getElementById('aiEventLog');
        if (!log) return;
        const line = document.createElement('div');
        line.className = 'event-line';
        const time = new Date().toLocaleTimeString();
        line.textContent = `[${time}] ${text}`;
        log.appendChild(line);
        log.scrollTop = log.scrollHeight;
        while (log.children.length > 50) log.removeChild(log.firstChild);
    }

    // -------- Narrator Overlay --------

    _setupNarratorOverlay() {
        // The overlay div is in HTML, we just need the show method
    }

    _showNarrator(text) {
        const overlay = document.getElementById('narratorOverlay');
        if (!overlay) return;
        overlay.textContent = text;
        overlay.style.display = 'block';
        overlay.style.opacity = '1';

        clearTimeout(this._narratorTimer);
        this._narratorTimer = setTimeout(() => {
            overlay.style.opacity = '0';
            setTimeout(() => { overlay.style.display = 'none'; }, 600);
        }, 6000);
    }

    // -------- Chat Panel (NPC Conversations) --------

    _setupChatPanel() {
        const panel = document.getElementById('chatPanel');
        const input = document.getElementById('chatInput');
        const sendBtn = document.getElementById('chatSend');
        const closeBtn = document.getElementById('chatClose');

        if (!panel || !input) return;

        // Close button
        if (closeBtn) {
            closeBtn.addEventListener('click', () => this._closeChat());
        }

        // Send message
        const sendMessage = async () => {
            const text = input.value.trim();
            if (!text || !this._activeNPCChat) return;
            input.value = '';

            const npc = this._activeNPCChat;
            this._appendChatMessage('You', text, 'player');
            this._setChatThinking(true);

            const response = await this.worldAI.chatWithNPC(npc.id, text);

            this._setChatThinking(false);

            if (response.dialogue) {
                this._appendChatMessage(npc.name, response.dialogue, 'npc');
            }

            // Show emotion change
            if (response.emotion) {
                this._updateChatEmotion(response.emotion, response.trust_score);
            }

            // Handle action trigger
            if (response.action_trigger && response.action_trigger !== 'NONE') {
                this._appendChatMessage('System', `${npc.name} → ${response.action_trigger}`, 'system');
                this.worldAI._processActionTrigger(npc.id, response.action_trigger);

                // Some actions should close chat
                if (['FLEE', 'WALK_AWAY', 'ATTACK'].includes(response.action_trigger)) {
                    setTimeout(() => this._closeChat(), 1500);
                }
            }
        };

        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') sendMessage();
            if (e.key === 'Escape') this._closeChat();
        });
        if (sendBtn) sendBtn.addEventListener('click', sendMessage);
    }

    _openChatWith(npc) {
        this._activeNPCChat = npc;
        this._chatOpen = true;

        const panel = document.getElementById('chatPanel');
        const input = document.getElementById('chatInput');
        if (!panel) return;

        // Clear old messages
        const messages = document.getElementById('chatMessages');
        if (messages) messages.innerHTML = '';

        // Set header
        this._setChatHeader(npc.name);

        // Show emotion/trust
        const aiState = this.worldAI.getNPCAIState(npc.id);
        if (aiState) {
            this._updateChatEmotion(aiState.emotion, aiState.trust_score);
        }

        // Show panel
        panel.style.display = 'flex';
        this.playerController.camera.detachControl();

        // Greeting
        const greeting = npc.config.dialogue?.greeting || 'Hello.';
        this._appendChatMessage(npc.name, greeting, 'npc');

        setTimeout(() => input?.focus(), 50);
    }

    _closeChat() {
        const panel = document.getElementById('chatPanel');
        if (panel) panel.style.display = 'none';
        this._chatOpen = false;
        this._activeNPCChat = null;

        const canvas = this.scene.getEngine().getRenderingCanvas();
        this.playerController.camera.attachControl(canvas, true);
    }

    _setChatHeader(name) {
        const title = document.getElementById('chatTitle');
        if (title) title.textContent = name;
    }

    _updateChatEmotion(emotion, trustScore) {
        const emotionEl = document.getElementById('chatEmotion');
        const trustEl = document.getElementById('chatTrust');
        if (emotionEl) emotionEl.textContent = emotion || 'NEUTRAL';
        if (trustEl) trustEl.textContent = trustScore != null ? `Trust: ${trustScore}/10` : '';
    }

    _setChatThinking(thinking) {
        const indicator = document.getElementById('chatThinking');
        if (indicator) indicator.style.display = thinking ? 'block' : 'none';
    }

    _appendChatMessage(sender, text, type) {
        const messages = document.getElementById('chatMessages');
        if (!messages) return;
        const msg = document.createElement('div');
        msg.className = `chat-msg chat-msg-${type}`;
        msg.innerHTML = `<span class="chat-sender">${sender}:</span> ${text}`;
        messages.appendChild(msg);
        messages.scrollTop = messages.scrollHeight;
    }
}
