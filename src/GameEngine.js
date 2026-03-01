/**
 * GameEngine - Main orchestrator. Initializes Babylon.js, coordinates all managers,
 * and runs the game loop. Everything is config-driven.
 */
import { ConfigManager } from './ConfigManager.js';
import { WorldManager } from './WorldManager.js';
import { PlayerController } from './PlayerController.js';
import { NPCManager } from './NPCManager.js';
import { AIBridge } from './AIBridge.js';
import { AIOrchestrator } from './AIOrchestrator.js';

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
        this.aiOrchestrator = null;

        this._hud = null;
        this._dialogUI = null;
        this._chatOpen = false;
        this._consoleOpen = false;
        this._interactionCooldown = 0;
        this._activeNPCChat = null; // NPC currently being chatted with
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

        // 7. Initialize AI Orchestrator (Groq LLM)
        this.aiOrchestrator = new AIOrchestrator(this);

        // 8. Setup HUD and UI
        this._setupHUD();
        this._setupConsole();
        this._setupNPCInteraction();
        this._setupAIPanel();
        this._setupChatPanel();

        // 9. Setup render loop
        this._setupRenderLoop();

        // 10. Handle window resize
        window.addEventListener('resize', () => this.babylonEngine.resize());

        // Expose orchestrator on GameAI
        window.GameAI.ai = this.aiOrchestrator;

        console.log('[GameEngine] Initialization complete. Game is ready.');
        console.log('[GameEngine] Press T to open AI chat. Press E near NPCs to talk.');
        console.log('[GameEngine] Enter your Groq API key in the AI Settings panel (top-right gear icon).');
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

        this._hud.innerHTML = `
            <div><strong>FPS:</strong> ${fps}</div>
            <div><strong>Pos:</strong> ${pos[0].toFixed(1)}, ${pos[1].toFixed(1)}, ${pos[2].toFixed(1)}</div>
            <div><strong>HP:</strong> ${stats.health}/${stats.maxHealth}</div>
            <div><strong>NPCs:</strong> ${npcCount}</div>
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
            if (e.key.toLowerCase() === 'e' && !this._consoleOpen) {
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
            // If AI is ready, open chat panel with this NPC
            if (this.aiOrchestrator.isReady()) {
                this._activeNPCChat = npc;
                this._openChatWith(npc);
            } else {
                // Fallback to static dialogue
                const greeting = npc.config.dialogue?.greeting || 'Hello.';
                this._showDialog(npc.name, greeting);
            }
            this.aiBridge.emitPlayerEvent('playerInteracted', {
                npcId: npc.id,
                npcName: npc.name,
                playerPosition: playerPos
            });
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
                    // Detach camera controls when console is open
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
            e.stopPropagation(); // Prevent game input while typing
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
        const apiKeyInput = document.getElementById('aiApiKey');
        const saveKeyBtn = document.getElementById('aiSaveKey');
        const modelSelect = document.getElementById('aiModel');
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

        // Load saved key from localStorage
        const savedKey = localStorage.getItem('groq_api_key');
        if (savedKey) {
            apiKeyInput.value = savedKey;
            this.aiOrchestrator.setApiKey(savedKey);
            this._updateAIStatus('connected', 'Connected');
        }

        const savedModel = localStorage.getItem('groq_model');
        if (savedModel && modelSelect) {
            modelSelect.value = savedModel;
            this.aiOrchestrator.setModel(savedModel);
        }

        // Save API key
        saveKeyBtn.addEventListener('click', () => {
            const key = apiKeyInput.value.trim();
            if (key) {
                this.aiOrchestrator.setApiKey(key);
                localStorage.setItem('groq_api_key', key);
                this._updateAIStatus('connected', 'Connected');
            } else {
                this._updateAIStatus('disconnected', 'No key');
            }
        });

        // Model change
        if (modelSelect) {
            modelSelect.addEventListener('change', () => {
                this.aiOrchestrator.setModel(modelSelect.value);
                localStorage.setItem('groq_model', modelSelect.value);
            });
        }

        // World orchestrator toggle
        if (worldToggle) {
            worldToggle.addEventListener('change', () => {
                if (worldToggle.checked) {
                    const interval = parseInt(worldInterval?.value) || 30;
                    this.aiOrchestrator.startWorldOrchestrator(interval);
                } else {
                    this.aiOrchestrator.stopWorldOrchestrator();
                }
            });
        }

        // Status callback
        this.aiOrchestrator.onStatus((status, data) => {
            if (status === 'thinking' || status === 'world-thinking') {
                this._updateAIStatus('thinking', status === 'world-thinking' ? 'World AI thinking...' : 'NPC thinking...');
            } else if (status === 'idle') {
                this._updateAIStatus('connected', 'Connected');
            } else if (status === 'event' && data) {
                this._appendEventLog(data);
            }
        });
    }

    _updateAIStatus(state, text) {
        const dot = document.getElementById('aiStatusDot');
        const label = document.getElementById('aiStatusText');
        if (dot) {
            dot.className = 'status-dot status-' + state;
        }
        if (label) label.textContent = text;
    }

    _appendEventLog(text) {
        const log = document.getElementById('aiEventLog');
        if (!log) return;
        const line = document.createElement('div');
        line.textContent = text;
        line.className = 'event-line';
        log.appendChild(line);
        log.scrollTop = log.scrollHeight;
        // Keep only last 50 entries
        while (log.children.length > 50) log.removeChild(log.firstChild);
    }

    // -------- Chat Panel (NPC Chat + Natural Language) --------

    _setupChatPanel() {
        const panel = document.getElementById('chatPanel');
        const input = document.getElementById('chatInput');
        const sendBtn = document.getElementById('chatSend');
        const closeBtn = document.getElementById('chatClose');
        const messages = document.getElementById('chatMessages');
        const modeToggle = document.getElementById('chatModeToggle');

        if (!panel || !input) return;

        this._chatMode = 'npc'; // 'npc' or 'command'

        // T key opens chat in command mode
        window.addEventListener('keydown', (e) => {
            if (e.key.toLowerCase() === 't' && !this._chatOpen && !this._consoleOpen && document.activeElement.tagName !== 'INPUT') {
                this._chatMode = 'command';
                this._activeNPCChat = null;
                this._openChat('Game Master', 'command');
            }
        });

        // Close button
        if (closeBtn) {
            closeBtn.addEventListener('click', () => this._closeChat());
        }

        // Send message
        const sendMessage = async () => {
            const text = input.value.trim();
            if (!text) return;
            input.value = '';

            this._appendChatMessage('You', text, 'player');

            if (this._chatMode === 'npc' && this._activeNPCChat) {
                // Chat with NPC
                const response = await this.aiOrchestrator.chatWithNPC(this._activeNPCChat.id, text);
                this._appendChatMessage(this._activeNPCChat.name, response, 'npc');
            } else {
                // Natural language command
                const result = await this.aiOrchestrator.executeNaturalLanguage(text);
                if (result.success) {
                    const msg = result.narration || result.interpretation || 'Done.';
                    this._appendChatMessage('Game Master', msg, 'gm');
                } else {
                    this._appendChatMessage('System', result.error, 'error');
                }
            }
        };

        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') sendMessage();
            if (e.key === 'Escape') this._closeChat();
        });
        if (sendBtn) sendBtn.addEventListener('click', sendMessage);

        // Mode toggle
        if (modeToggle) {
            modeToggle.addEventListener('click', () => {
                if (this._chatMode === 'npc') {
                    this._chatMode = 'command';
                    this._activeNPCChat = null;
                    this._setChatHeader('Game Master', 'command');
                } else {
                    this._chatMode = 'npc';
                    this._setChatHeader('NPC Chat', 'npc');
                }
            });
        }
    }

    _openChatWith(npc) {
        this._chatMode = 'npc';
        this._activeNPCChat = npc;
        this._openChat(npc.name, 'npc');

        // Add greeting message
        const greeting = npc.config.dialogue?.greeting || 'Hello.';
        this._appendChatMessage(npc.name, greeting, 'npc');
    }

    _openChat(title, mode) {
        const panel = document.getElementById('chatPanel');
        const input = document.getElementById('chatInput');
        if (!panel) return;

        this._chatOpen = true;
        panel.style.display = 'flex';

        // Clear old messages
        const messages = document.getElementById('chatMessages');
        if (messages) messages.innerHTML = '';

        this._setChatHeader(title, mode);

        // Detach camera
        this.playerController.camera.detachControl();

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

    _setChatHeader(title, mode) {
        const header = document.getElementById('chatTitle');
        const modeLabel = document.getElementById('chatModeLabel');
        if (header) header.textContent = title;
        if (modeLabel) {
            modeLabel.textContent = mode === 'npc' ? 'NPC Chat' : 'AI Commands';
        }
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
