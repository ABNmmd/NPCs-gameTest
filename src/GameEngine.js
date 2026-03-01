/**
 * GameEngine - Main orchestrator. Initializes Babylon.js, coordinates all managers,
 * and runs the game loop. Everything is config-driven.
 */
import { ConfigManager } from './ConfigManager.js';
import { WorldManager } from './WorldManager.js';
import { PlayerController } from './PlayerController.js';
import { NPCManager } from './NPCManager.js';
import { AIBridge } from './AIBridge.js';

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

        this._hud = null;
        this._dialogUI = null;
        this._consoleOpen = false;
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

        // 7. Setup HUD and UI
        this._setupHUD();
        this._setupConsole();
        this._setupNPCInteraction();

        // 8. Setup render loop
        this._setupRenderLoop();

        // 9. Handle window resize
        window.addEventListener('resize', () => this.babylonEngine.resize());

        console.log('[GameEngine] Initialization complete. Game is ready.');
        console.log('[GameEngine] Press ` (backtick) to open command console.');
        console.log('[GameEngine] Press E near an NPC to interact.');
        console.log('[GameEngine] Type GameAI.help() in browser console for AI API reference.');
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
            const greeting = npc.config.dialogue?.greeting || 'Hello.';
            this._showDialog(npc.name, greeting);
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
}
