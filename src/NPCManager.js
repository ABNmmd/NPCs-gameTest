/**
 * NPCManager - Manages all NPCs: spawning, behaviors, interactions, and AI control.
 * NPCs can be created dynamically via JSON config at any time.
 */
export class NPCManager {
    constructor(scene, configManager, worldManager) {
        this.scene = scene;
        this.configManager = configManager;
        this.worldManager = worldManager;

        this.templates = {};        // template name -> config
        this.npcs = new Map();      // id -> NPC object
        this.guiTexture = null;     // For name labels

        this._eventListeners = [];
    }

    /** Initialize NPC system and spawn initial NPCs from config */
    initialize() {
        // Create fullscreen GUI for labels
        this.guiTexture = BABYLON.GUI.AdvancedDynamicTexture.CreateFullscreenUI('npcUI', true, this.scene);

        const cfg = this.configManager.get('npcs');
        this.templates = cfg.templates || {};

        // Spawn initial NPC instances from config
        for (const inst of (cfg.instances || [])) {
            this.spawnNPC(inst);
        }
        console.log(`[NPCManager] Initialized with ${this.npcs.size} NPCs and ${Object.keys(this.templates).length} templates.`);
    }

    /**
     * Spawn a new NPC dynamically.
     * @param {Object} config - NPC instance config:
     *   { id, name, template?, position, overrides?, appearance?, behavior?, dialogue? }
     * @returns {Object} The NPC object, or null on failure.
     */
    spawnNPC(config) {
        if (!config.id) {
            config.id = 'npc_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
        }
        if (this.npcs.has(config.id)) {
            console.warn(`[NPCManager] NPC '${config.id}' already exists.`);
            return this.npcs.get(config.id);
        }

        // Merge template with overrides
        let finalConfig = {};
        if (config.template && this.templates[config.template]) {
            finalConfig = JSON.parse(JSON.stringify(this.templates[config.template]));
        }
        // Apply top-level overrides
        if (config.overrides) {
            finalConfig = this._deepMerge(finalConfig, config.overrides);
        }
        // Direct properties override template too
        if (config.appearance) finalConfig.appearance = this._deepMerge(finalConfig.appearance || {}, config.appearance);
        if (config.behavior) finalConfig.behavior = this._deepMerge(finalConfig.behavior || {}, config.behavior);
        if (config.dialogue) finalConfig.dialogue = this._deepMerge(finalConfig.dialogue || {}, config.dialogue);
        if (config.stats) finalConfig.stats = this._deepMerge(finalConfig.stats || {}, config.stats);

        finalConfig.id = config.id;
        finalConfig.name = config.name || config.id;
        finalConfig.position = config.position || [0, 0, 0];

        // Merge AI config (template ai + instance ai override)
        if (config.ai) {
            finalConfig.ai = this._deepMerge(finalConfig.ai || {}, config.ai);
        }

        // Create NPC object
        const npc = {
            id: finalConfig.id,
            name: finalConfig.name,
            config: finalConfig,
            mesh: null,
            label: null,
            state: {
                currentBehavior: finalConfig.behavior?.type || 'idle',
                spawnPosition: [...finalConfig.position],
                wanderTarget: null,
                wanderTimer: 0,
                patrolIndex: 0,
                patrolWaitTimer: 0,
                moveTarget: null,
                moveCallback: null,
                isMoving: false,
                currentAction: null,
                followTarget: null,
                customData: {}
            },
            stats: { ...(finalConfig.stats || { health: 50, maxHealth: 50 }) }
        };

        // Create mesh
        npc.mesh = this._createNPCMesh(finalConfig);

        // Create floating name label
        npc.label = this._createLabel(npc);

        // Add shadow casting
        if (this.worldManager.shadowGenerator) {
            const childMeshes = npc.mesh.getChildMeshes ? npc.mesh.getChildMeshes() : [];
            for (const child of childMeshes) {
                this.worldManager.shadowGenerator.addShadowCaster(child);
            }
        }

        this.npcs.set(npc.id, npc);
        this._emit('npcSpawned', { id: npc.id, name: npc.name, position: finalConfig.position });
        console.log(`[NPCManager] Spawned NPC: ${npc.name} (${npc.id})`);
        return npc;
    }

    /** Remove an NPC by id */
    removeNPC(id) {
        const npc = this.npcs.get(id);
        if (!npc) return false;

        if (npc.label) {
            npc.label.container.dispose();
        }
        if (npc.mesh) {
            npc.mesh.dispose();
        }
        this.npcs.delete(id);
        this._emit('npcRemoved', { id });
        console.log(`[NPCManager] Removed NPC: ${id}`);
        return true;
    }

    /** Update all NPCs (called each frame) */
    update(deltaTime, playerPosition) {
        for (const [, npc] of this.npcs) {
            this._updateBehavior(npc, deltaTime, playerPosition);
        }
    }

    /** Move an NPC to a target position */
    moveNPCTo(id, targetPosition, speed, callback) {
        const npc = this.npcs.get(id);
        if (!npc) return false;
        npc.state.moveTarget = new BABYLON.Vector3(targetPosition[0], targetPosition[1], targetPosition[2]);
        npc.state.currentBehavior = 'moveTo';
        npc.state.moveSpeed = speed || npc.config.behavior?.speed || 2;
        npc.state.moveCallback = callback || null;
        return true;
    }

    /** Make an NPC follow a target (player mesh or another NPC id) */
    setNPCFollow(id, targetMeshOrId, distance) {
        const npc = this.npcs.get(id);
        if (!npc) return false;
        if (typeof targetMeshOrId === 'string') {
            const targetNPC = this.npcs.get(targetMeshOrId);
            if (targetNPC) npc.state.followTarget = targetNPC.mesh;
        } else {
            npc.state.followTarget = targetMeshOrId;
        }
        npc.state.followDistance = distance || 3;
        npc.state.currentBehavior = 'follow';
        return true;
    }

    /** Update NPC behavior config at runtime */
    updateNPCBehavior(id, behaviorConfig) {
        const npc = this.npcs.get(id);
        if (!npc) return false;
        npc.config.behavior = this._deepMerge(npc.config.behavior || {}, behaviorConfig);
        npc.state.currentBehavior = behaviorConfig.type || npc.state.currentBehavior;
        return true;
    }

    /** Update NPC dialogue at runtime */
    updateNPCDialogue(id, dialogueConfig) {
        const npc = this.npcs.get(id);
        if (!npc) return false;
        npc.config.dialogue = this._deepMerge(npc.config.dialogue || {}, dialogueConfig);
        return true;
    }

    /** Make NPC say something (emits event for UI) */
    npcSay(id, message) {
        const npc = this.npcs.get(id);
        if (!npc) return false;
        this._emit('npcSpeak', { id, name: npc.name, message });
        return true;
    }

    /** Get NPC closest to a position within range */
    getNearestNPC(position, maxRange) {
        let nearest = null;
        let nearestDist = maxRange;
        const pos = new BABYLON.Vector3(position[0], position[1], position[2]);
        for (const [, npc] of this.npcs) {
            const dist = BABYLON.Vector3.Distance(pos, npc.mesh.position);
            if (dist < nearestDist) {
                nearestDist = dist;
                nearest = npc;
            }
        }
        return nearest;
    }

    /** Serialize all NPCs for AI state */
    serializeAll() {
        const result = [];
        for (const [, npc] of this.npcs) {
            result.push(this.serializeNPC(npc.id));
        }
        return result;
    }

    /** Serialize a single NPC */
    serializeNPC(id) {
        const npc = this.npcs.get(id);
        if (!npc) return null;
        const pos = npc.mesh.position;
        return {
            id: npc.id,
            name: npc.name,
            position: [pos.x, pos.y, pos.z],
            behavior: npc.state.currentBehavior,
            stats: { ...npc.stats },
            dialogue: npc.config.dialogue,
            isMoving: npc.state.isMoving,
            customData: { ...npc.state.customData },
            ai: npc.config.ai || null
        };
    }

    /** Register an NPC template at runtime */
    registerTemplate(name, templateConfig) {
        this.templates[name] = templateConfig;
        console.log(`[NPCManager] Registered template: ${name}`);
    }

    /** Subscribe to NPC events */
    onEvent(callback) {
        this._eventListeners.push(callback);
        return () => {
            this._eventListeners = this._eventListeners.filter(cb => cb !== callback);
        };
    }

    // -------- Behavior System --------

    _updateBehavior(npc, dt, playerPosition) {
        switch (npc.state.currentBehavior) {
            case 'idle':
                this._behaviorIdle(npc, dt);
                break;
            case 'wander':
                this._behaviorWander(npc, dt);
                break;
            case 'patrol':
                this._behaviorPatrol(npc, dt);
                break;
            case 'follow':
                this._behaviorFollow(npc, dt);
                break;
            case 'moveTo':
                this._behaviorMoveTo(npc, dt);
                break;
            default:
                this._behaviorIdle(npc, dt);
        }
    }

    _behaviorIdle(npc, dt) {
        npc.state.isMoving = false;
        // Occasionally rotate to look around
        npc.state.wanderTimer = (npc.state.wanderTimer || 0) + dt;
        if (npc.state.wanderTimer > 4 + Math.random() * 4) {
            npc.state.wanderTimer = 0;
            npc.mesh.rotation.y += (Math.random() - 0.5) * Math.PI * 0.5;
        }
    }

    _behaviorWander(npc, dt) {
        const behavior = npc.config.behavior;
        const speed = behavior.speed || 1.5;
        const radius = behavior.wanderRadius || 8;
        const spawn = npc.state.spawnPosition;

        // Pick a random target if we don't have one
        if (!npc.state.wanderTarget) {
            npc.state.wanderTimer = (behavior.idleDurationMin || 2) +
                Math.random() * ((behavior.idleDurationMax || 6) - (behavior.idleDurationMin || 2));
            npc.state.isMoving = false;
        }

        if (!npc.state.wanderTarget && npc.state.wanderTimer > 0) {
            npc.state.wanderTimer -= dt;
            if (npc.state.wanderTimer <= 0) {
                // Pick new random target within radius
                const angle = Math.random() * Math.PI * 2;
                const dist = Math.random() * radius;
                npc.state.wanderTarget = new BABYLON.Vector3(
                    spawn[0] + Math.cos(angle) * dist,
                    0,
                    spawn[2] + Math.sin(angle) * dist
                );
            }
            return;
        }

        if (npc.state.wanderTarget) {
            npc.state.isMoving = true;
            const moved = this._moveToward(npc, npc.state.wanderTarget, speed, dt);
            if (moved) {
                // Reached target
                npc.state.wanderTarget = null;
            }
        }
    }

    _behaviorPatrol(npc, dt) {
        const behavior = npc.config.behavior;
        const points = behavior.patrolPoints || [];
        if (points.length === 0) {
            this._behaviorIdle(npc, dt);
            return;
        }

        const speed = behavior.speed || 2;
        const waitTime = behavior.waitTimeAtPoint || 2;

        // Wait at patrol point
        if (npc.state.patrolWaitTimer > 0) {
            npc.state.patrolWaitTimer -= dt;
            npc.state.isMoving = false;
            return;
        }

        const targetPt = points[npc.state.patrolIndex];
        const target = new BABYLON.Vector3(targetPt[0], targetPt[1], targetPt[2]);
        npc.state.isMoving = true;

        const reached = this._moveToward(npc, target, speed, dt);
        if (reached) {
            npc.state.patrolWaitTimer = waitTime;
            npc.state.patrolIndex = (npc.state.patrolIndex + 1) % points.length;
        }
    }

    _behaviorFollow(npc, dt) {
        const target = npc.state.followTarget;
        if (!target || !target.position) {
            npc.state.isMoving = false;
            return;
        }

        const dist = BABYLON.Vector3.Distance(npc.mesh.position, target.position);
        const followDist = npc.state.followDistance || 3;

        if (dist > followDist) {
            npc.state.isMoving = true;
            const speed = npc.config.behavior?.speed || 2;
            this._moveToward(npc, target.position, speed * 1.2, dt);
        } else {
            npc.state.isMoving = false;
            // Face the target
            const dir = target.position.subtract(npc.mesh.position);
            if (dir.length() > 0.1) {
                npc.mesh.rotation.y = Math.atan2(dir.x, dir.z);
            }
        }
    }

    _behaviorMoveTo(npc, dt) {
        if (!npc.state.moveTarget) {
            npc.state.currentBehavior = 'idle';
            npc.state.isMoving = false;
            return;
        }

        npc.state.isMoving = true;
        const speed = npc.state.moveSpeed || 2;
        const reached = this._moveToward(npc, npc.state.moveTarget, speed, dt);

        if (reached) {
            npc.state.isMoving = false;
            npc.state.currentBehavior = npc.config.behavior?.type || 'idle';
            const cb = npc.state.moveCallback;
            npc.state.moveTarget = null;
            npc.state.moveCallback = null;
            this._emit('npcReachedTarget', { id: npc.id, position: this.serializeNPC(npc.id)?.position });
            if (cb) cb(npc);
        }
    }

    /**
     * Move NPC toward a target position.
     * @returns {boolean} true if the NPC has reached the target.
     */
    _moveToward(npc, target, speed, dt) {
        const direction = target.subtract(npc.mesh.position);
        direction.y = 0; // Keep on ground plane
        const dist = direction.length();

        if (dist < 0.3) {
            return true; // Arrived
        }

        direction.normalize();
        const step = Math.min(speed * dt, dist);
        npc.mesh.position.addInPlace(direction.scale(step));

        // Face movement direction
        npc.mesh.rotation.y = Math.atan2(direction.x, direction.z);

        // Keep on ground
        const groundY = this.worldManager.getGroundHeight(npc.mesh.position.x, npc.mesh.position.z);
        npc.mesh.position.y = groundY;

        return false;
    }

    // -------- Mesh Creation --------

    _createNPCMesh(cfg) {
        const app = cfg.appearance || {
            bodyHeight: 1.1,
            bodyWidth: 0.55,
            headDiameter: 0.45,
            material: { diffuseColor: [0.7, 0.7, 0.7] }
        };

        const root = new BABYLON.TransformNode(cfg.id + '_root', this.scene);

        // Body
        const body = BABYLON.MeshBuilder.CreateCylinder(cfg.id + '_body', {
            height: app.bodyHeight,
            diameter: app.bodyWidth,
            tessellation: 10
        }, this.scene);
        body.position.y = app.bodyHeight / 2;
        body.parent = root;

        // Head
        const head = BABYLON.MeshBuilder.CreateSphere(cfg.id + '_head', {
            diameter: app.headDiameter,
            segments: 8
        }, this.scene);
        head.position.y = app.bodyHeight + app.headDiameter * 0.35;
        head.parent = root;

        // Material
        const mat = new BABYLON.StandardMaterial(cfg.id + '_mat', this.scene);
        const dc = app.material?.diffuseColor || [0.7, 0.7, 0.7];
        mat.diffuseColor = new BABYLON.Color3(dc[0], dc[1], dc[2]);
        if (app.material?.specularColor) {
            const sc = app.material.specularColor;
            mat.specularColor = new BABYLON.Color3(sc[0], sc[1], sc[2]);
        }
        body.material = mat;
        head.material = mat;

        body.receiveShadows = true;
        head.receiveShadows = true;

        // Position
        const pos = cfg.position || [0, 0, 0];
        root.position = new BABYLON.Vector3(pos[0], pos[1], pos[2]);

        return root;
    }

    _createLabel(npc) {
        if (!this.guiTexture) return null;

        const container = new BABYLON.GUI.Rectangle(npc.id + '_labelBg');
        container.width = '140px';
        container.height = '30px';
        container.cornerRadius = 6;
        container.color = 'white';
        container.thickness = 1;
        container.background = 'rgba(0, 0, 0, 0.5)';
        this.guiTexture.addControl(container);

        const text = new BABYLON.GUI.TextBlock(npc.id + '_labelText');
        text.text = npc.name;
        text.color = 'white';
        text.fontSize = 14;
        text.fontFamily = 'Arial';
        container.addControl(text);

        // Link to mesh, floating above head
        const linkOffset = (npc.config.appearance?.bodyHeight || 1.1) +
                           (npc.config.appearance?.headDiameter || 0.45) + 0.3;
        container.linkWithMesh(npc.mesh);
        container.linkOffsetY = -60;

        return { container, text };
    }

    // -------- Utilities --------

    _deepMerge(target, source) {
        const result = { ...target };
        for (const key of Object.keys(source)) {
            if (
                source[key] && typeof source[key] === 'object' && !Array.isArray(source[key]) &&
                target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])
            ) {
                result[key] = this._deepMerge(target[key], source[key]);
            } else {
                result[key] = source[key];
            }
        }
        return result;
    }

    _emit(event, data) {
        for (const cb of this._eventListeners) {
            try { cb(event, data); } catch (e) { console.error('[NPCManager] Event error:', e); }
        }
    }
}
